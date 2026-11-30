/**
 * 火山方舟（Doubao Seedream）最小客户端：网关嗅探 + 模型可达性探测 + 生图。
 *
 * 两条血泪规则（沿用 workspace 里 imgforge 的结论）：
 *  1) 网关必须和 key 配对。套餐（Agent Plan）的 key 要用 /api/plan/v3，
 *     按量的 key 用 /api/v3；配错一律 401，且空 body 探测区分不出来，
 *     必须带真参数（401 才是"这网关不对"的铁证）。
 *  2) 模型 id 必须带日期后缀，裸名一律 404。
 */

import { readFile } from 'node:fs/promises';
import path from 'node:path';

const PLAN_BASE = 'https://ark.cn-beijing.volces.com/api/plan/v3';
const PAYG_BASE = 'https://ark.cn-beijing.volces.com/api/v3';

/** 带稳定错误码的失败：HTTP 与工具层都靠它对调用方说话 */
export class PetError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PetError';
    this.code = code;
  }
}

const fail = (code, message) => new PetError(code, message);

/** 参考图上限：官方文档口径 + 未知模型走保守默认 */
const REFERENCE_LIMITS = {
  'doubao-seedream-5-5': 10,
  'doubao-seedream-5-0-pro': 10,
  'doubao-seedream-5-0-flash': 10,
  'doubao-seedream-4-0': 14,
};
const REFERENCE_DEFAULT_MAX = 10;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_IMAGE_BYTES = 24 * 1024 * 1024;

const modelKeyOf = (model) => String(model || '').replace(/-\d{6}$/, '');

/**
 * 这个模型能收几张参考图。
 * @returns {{max:number, known:boolean}} known=false 表示官方口径里没写，按保守默认处理
 */
export function referenceLimitFor(model) {
  const key = modelKeyOf(model);
  const max = REFERENCE_LIMITS[key];
  return max == null
    ? { max: REFERENCE_DEFAULT_MAX, known: false }
    : { max, known: true };
}

/** 从 magic bytes 判断真实类型，不信任扩展名与外部声明的 mime */
function mimeFromBuffer(buf) {
  if (buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

function safeHost(url) {
  try { return new URL(url).host; } catch { return ''; }
}

/**
 * 归一化参考图输入，顺带做全部安全校验。
 *
 * 接受：http(s) URL、`data:image/*;base64,...`、（仅 allowLocalFile 时）本机绝对路径。
 * 返回的 `sources` 只含可用于展示的元信息：**不给完整 URL、不给本地路径、不给 base64**。
 *
 * @param {string|string[]} inputs 原始输入
 * @param {{allowLocalFile?: boolean}} options HTTP 层必须传 false
 * @returns {Promise<{images:string[], sources:object[], totalBytes:number}>}
 */
export async function normalizeImages(inputs, { allowLocalFile = false } = {}) {
  const raw = Array.isArray(inputs) ? inputs : (inputs == null || inputs === '' ? [] : [inputs]);
  const images = [];
  const sources = [];
  let totalBytes = 0;

  for (const item of raw) {
    const value = String(item == null ? '' : item).trim();
    if (!value) continue;

    if (/^https?:\/\//i.test(value)) {
      images.push(value);
      sources.push({ kind: 'url', host: safeHost(value) });
      continue;
    }

    if (/^data:/i.test(value)) {
      const m = /^data:(image\/(?:png|jpeg|jpg|webp));base64,([A-Za-z0-9+/=\s]+)$/i.exec(value);
      if (!m) throw fail('REFERENCE_BAD_SCHEME', 'data URL 必须是 image/png、image/jpeg 或 image/webp 的 base64 形式');
      const payload = m[2].replace(/\s/g, '');
      const bytes = Math.floor((payload.length * 3) / 4);
      if (bytes > MAX_IMAGE_BYTES) {
        throw fail('REFERENCE_TOO_LARGE', `单张参考图不能超过 ${MAX_IMAGE_BYTES / 1024 / 1024}MB`);
      }
      totalBytes += bytes;
      images.push(value);
      sources.push({ kind: 'data-url', mime: m[1].toLowerCase(), bytes });
      continue;
    }

    // 走到这里就是本机路径（含盘符、file://、UNC）
    if (!allowLocalFile) {
      throw fail('REFERENCE_FORBIDDEN_LOCAL_PATH', 'HTTP 接口不接受本机文件路径，请改传图片 URL 或 data URL');
    }
    const abs = path.resolve(value.replace(/^file:\/\/\/?/i, ''));
    let buf;
    try {
      buf = await readFile(abs);
    } catch {
      throw fail('REFERENCE_FILE_NOT_FOUND', '参考图文件读不到（路径不存在的可能性最大）');
    }
    if (buf.length > MAX_IMAGE_BYTES) {
      throw fail('REFERENCE_TOO_LARGE', `单张参考图不能超过 ${MAX_IMAGE_BYTES / 1024 / 1024}MB`);
    }
    const mime = mimeFromBuffer(buf);
    if (!mime) throw fail('REFERENCE_NOT_IMAGE', '这个文件不是 PNG / JPEG / WebP 图片');
    totalBytes += buf.length;
    images.push(`data:${mime};base64,${buf.toString('base64')}`);
    sources.push({ kind: 'file', name: path.basename(abs), bytes: buf.length, mime });
  }

  if (totalBytes > MAX_TOTAL_IMAGE_BYTES) {
    throw fail('REFERENCE_TOO_LARGE', `参考图总量不能超过 ${MAX_TOTAL_IMAGE_BYTES / 1024 / 1024}MB`);
  }
  return { images, sources, totalBytes };
}

export { REFERENCE_DEFAULT_MAX, MAX_IMAGE_BYTES, MAX_TOTAL_IMAGE_BYTES };

/** 已知的 ImageGeneration 模型（2026-11 快照，用于没有 /models 接口时兜底） */
const KNOWN_IMAGE_MODELS = [
  'doubao-seedream-5-0-flash-260915',
  'doubao-seedream-5-0-pro-260628',
  'doubao-seedream-5-5-261028',
  'doubao-seedream-4-5-251128',
  'doubao-seedream-4-0-250828',
  'doubao-seedream-5-0-260128',
];

const DEFAULT_MODEL = 'doubao-seedream-5-0-flash-260915';

function billingModeOf(base) {
  return /\/api\/plan\//i.test(String(base)) ? 'plan' : 'payg';
}

async function fetchJson(url, init, timeoutMs = 30000) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: res.status, ok: res.ok, json, text };
}

function apiError(json, text) {
  const e = json && json.error;
  return {
    code: (e && e.code) || '',
    message: (e && e.message) || String(text || '').slice(0, 240),
  };
}

/**
 * 只给一把 key，判断它属于哪个数据面。
 * 用带真参数的请求：正确网关回 400 InvalidParameter 或 404 UnsupportedModel，
 * 错误网关回 401 AuthenticationError。全程不出图、不计费。
 */
export async function detectGateway(apiKey) {
  const results = [];
  const body = JSON.stringify({
    model: DEFAULT_MODEL, prompt: 'probe', size: '99999x99999', response_format: 'url',
  });
  for (const base of [PLAN_BASE, PAYG_BASE]) {
    try {
      const r = await fetchJson(`${base}/images/generations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body,
      });
      const wrong = r.status === 401 || r.status === 403;
      results.push({ base, mode: billingModeOf(base), status: r.status, usable: !wrong && r.status > 0, error: wrong ? apiError(r.json, r.text) : null });
    } catch (err) {
      results.push({ base, mode: billingModeOf(base), status: 0, usable: false, error: { code: '', message: String(err && err.message || err) } });
    }
  }
  return results;
}

/** 空 body 只能证明"key 存在"，不能证明网关对；这里只用来给 401 排错时补充线索 */
export async function keyExists(apiKey) {
  try {
    const r = await fetchJson(`${PLAN_BASE}/images/generations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: '{}',
    });
    return { status: r.status, ok: r.status === 400 };
  } catch {
    return { status: 0, ok: false };
  }
}

/** 拉模型清单：优先问 /models，端点不存在时回退内置表 */
export async function listModels(apiKey, base) {
  const known = new Set(KNOWN_IMAGE_MODELS);
  let listed = [];
  try {
    const r = await fetchJson(`${base}/models`, { headers: { Authorization: `Bearer ${apiKey}` } });
    if (r.ok && r.json && Array.isArray(r.json.data)) {
      listed = r.json.data
        .filter((m) => /ImageGeneration/i.test(m.domain || '') || (m.api_supported && m.api_supported['images/generations']))
        .map((m) => m.id || m.name)
        .filter(Boolean);
      for (const id of listed) known.add(id);
    }
  } catch { /* 忽略，用内置表 */ }
  return { listed, candidates: [...known] };
}

/**
 * 逐个模型做免费可达性探测。
 * 400 InvalidParameter → 可达；404 → 不在套餐/未开通；401 → 网关不配对；429 → 额度。
 */
export async function probeModels(apiKey, base, candidates) {
  const out = [];
  for (const id of candidates) {
    let entry = { id, reachable: false, status: 0, state: 'unknown', detail: '' };
    try {
      const r = await fetchJson(`${base}/images/generations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ model: id, prompt: 'probe', size: '99999x99999', response_format: 'url' }),
      }, 20000);
      const err = apiError(r.json, r.text);
      entry.status = r.status;
      entry.detail = err.message.slice(0, 160);
      if (r.ok) { entry.reachable = true; entry.state = 'ok'; }
      else if (r.status === 400 && /InvalidParameter/i.test(r.text || '')) { entry.reachable = true; entry.state = 'reachable'; }
      else if (r.status === 404) entry.state = 'absent';
      else if (r.status === 401) entry.state = 'unauthenticated';
      else if (r.status === 429) entry.state = 'quota';
      else entry.state = 'error';
    } catch (err) {
      entry.state = 'network';
      entry.detail = String(err && err.message || err).slice(0, 160);
    }
    out.push(entry);
  }
  return out;
}

function detectExt(buf) {
  if (buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50) return 'png';
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8) return 'jpg';
  if (buf.length > 12 && buf.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  return 'bin';
}

/**
 * 真出一张图：一次请求一张（seedream-5-0 不支持 sequential 批量参数），
 * 返回落盘后的文件路径。
 *
 * `images` 是已归一化的参考图列表（URL 或 data URL）：空数组时请求体与旧版**完全一致**。
 */
export async function generateImage({ apiKey, base, model, prompt, size = '2K', count = 1, images = [], outDir, fileBase = 'doubao' }) {
  const { writeFile, mkdir } = await import('node:fs/promises');
  const pathMod = await import('node:path');
  await mkdir(outDir, { recursive: true });
  const files = [];
  const errors = [];
  const n = Math.max(1, Math.min(4, Number(count) || 1));
  const refs = Array.isArray(images) ? images.filter(Boolean) : [];
  for (let k = 0; k < n; k++) {
    const body = { model, prompt, size, response_format: 'url', watermark: false };
    if (refs.length) body.image = refs.length === 1 ? refs[0] : refs;
    const r = await fetchJson(`${base}/images/generations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(body),
    }, 300000);
    if (!r.ok) {
      const err = apiError(r.json, r.text);
      // 把"模型不吃参考图"这类参数错误升级成稳定错误码，避免调用方以为是我们写坏了
      if (refs.length && r.status === 400 && /image|InvalidParameter/i.test(r.text || '')) {
        err.code = err.code || 'REFERENCE_MODEL_UNSUPPORTED';
      }
      errors.push(err);
      break;
    }
    const data = (r.json && Array.isArray(r.json.data)) ? r.json.data : [];
    for (let i = 0; i < data.length; i++) {
      const url = data[i] && data[i].url;
      if (!url) { errors.push({ code: '', message: '响应里没有图片 url（可能审核未通过）' }); continue; }
      try {
        const img = await fetch(url, { signal: AbortSignal.timeout(120000) });
        const buf = Buffer.from(await img.arrayBuffer());
        const ext = detectExt(buf);
        const name = `${fileBase}_${Date.now()}_${k}${data.length > 1 ? `_${i}` : ''}.${ext}`;
        const fp = pathMod.join(outDir, name);
        await writeFile(fp, buf);
        files.push({ path: fp, name, bytes: buf.length, model, size });
      } catch (err) {
        errors.push({ code: '', message: `下载失败: ${String(err && err.message || err)}` });
      }
    }
  }
  return { files, errors, model, size, inputCount: refs.length };
}

export { PLAN_BASE, PAYG_BASE, KNOWN_IMAGE_MODELS, DEFAULT_MODEL, billingModeOf };
