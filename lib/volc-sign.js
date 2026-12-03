/**
 * 火山引擎 OpenAPI V4 签名（HMAC-SHA256），零依赖实现。
 *
 * 用于调用控制面接口，例如：
 *   POST https://ark.cn-beijing.volcengineapi.com/?Action=GetAFPUsage&Version=2024-01-01
 *
 * 为什么需要它：GET /api/v3/* 这类数据面只认 ARK API Key，读不到额度；
 * 额度在控制面，控制面只认 V4 签名（AK/SK 或 STS），不接受 Bearer API Key。
 *
 * 规范要点（与 AWS SigV4 同源，签名键派生层级为 date → region → service → request）：
 *   CanonicalRequest = METHOD \n URI \n Query \n Headers \n SignedHeaders \n sha256(body)
 *   StringToSign     = HMAC-SHA256 \n X-Date \n scope \n sha256(CanonicalRequest)
 *   SigningKey       = HMAC(HMAC(HMAC(HMAC(secret, date), region), service), 'request')
 *   Authorization    = HMAC-SHA256 Credential=<ak>/<scope>, SignedHeaders=<...>, Signature=<hex>
 */

import { createHash, createHmac } from 'node:crypto';

const ALGORITHM = 'HMAC-SHA256';
const SERVICE = 'ark';
const REGION = 'cn-beijing';
const HOST = 'ark.cn-beijing.volcengineapi.com';

const sha256Hex = (data) => createHash('sha256').update(data, 'utf8').digest('hex');
const hmac = (key, data) => createHmac('sha256', key).update(data, 'utf8').digest();

/** RFC3986 编码：签名要求 encodeURIComponent 的超集（! ' ( ) * 也要编码） */
function encodeRfc3986(str) {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function canonicalQuery(searchParams) {
  const pairs = [];
  for (const [k, v] of searchParams.entries()) pairs.push([encodeRfc3986(k), encodeRfc3986(v)]);
  pairs.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : (a[0] < b[0] ? -1 : 1)));
  return pairs.map(([k, v]) => `${k}=${v}`).join('&');
}

function amzDate(now = new Date()) {
  const iso = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  return iso;            // 20261203T093909Z
}

/**
 * 签一个 POST 请求（控制面 action 都是 POST + JSON body）。
 *
 * @param {object} opts
 * @param {string} opts.accessKey   AKLT...
 * @param {string} opts.secretKey   密钥
 * @param {string} opts.action      e.g. 'GetAFPUsage'
 * @param {string} [opts.version]   默认 '2024-01-01'
 * @param {object} [opts.body]      请求体对象，默认 {}
 * @param {string} [opts.sessionToken] STS 的 X-Security-Token（可选）
 * @returns {{url:string, method:string, headers:object, body:string}}
 */
export function signOpenApi({ accessKey, secretKey, action, version = '2024-01-01', body = {}, sessionToken = '' }) {
  if (!accessKey || !secretKey) throw new Error('缺少 AccessKey / SecretKey');

  const payload = JSON.stringify(body ?? {});
  const now = new Date();
  const xDate = amzDate(now);
  const shortDate = xDate.slice(0, 8);
  const host = HOST;

  const url = new URL(`https://${host}/`);
  url.searchParams.set('Action', action);
  url.searchParams.set('Version', version);
  const query = canonicalQuery(url.searchParams);

  const payloadHash = sha256Hex(payload);
  const headers = {
    'content-type': 'application/json',
    host,
    'x-content-sha256': payloadHash,
    'x-date': xDate,
  };
  if (sessionToken) headers['x-security-token'] = sessionToken;

  const signedHeaderNames = Object.keys(headers).sort();
  const canonicalHeaders = signedHeaderNames.map((h) => `${h}:${String(headers[h]).trim()}\n`).join('');
  const signedHeaders = signedHeaderNames.join(';');

  const canonicalRequest = [
    'POST',
    '/',
    query,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const scope = `${shortDate}/${REGION}/${SERVICE}/request`;
  const stringToSign = [ALGORITHM, xDate, scope, sha256Hex(canonicalRequest)].join('\n');

  const kDate = hmac(secretKey, shortDate);
  const kRegion = hmac(kDate, REGION);
  const kService = hmac(kRegion, SERVICE);
  const kSigning = hmac(kService, 'request');
  const signature = createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

  const authorization = `${ALGORITHM} Credential=${accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  return {
    url: `https://${host}/?${query}`,
    method: 'POST',
    body: payload,
    headers: {
      'Content-Type': 'application/json',
      Host: host,
      'X-Date': xDate,
      'X-Content-Sha256': payloadHash,
      ...(sessionToken ? { 'X-Security-Token': sessionToken } : {}),
      Authorization: authorization,
    },
  };
}

/** 调一个控制面 action 并返回解析后的 JSON（失败抛错，错误里带 Code/Message） */
export async function callOpenApi({ accessKey, secretKey, action, version, body, sessionToken, timeoutMs = 20000 }) {
  const signed = signOpenApi({ accessKey, secretKey, action, version, body, sessionToken });
  const res = await fetch(signed.url, {
    method: signed.method,
    headers: signed.headers,
    body: signed.body,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  const meta = (json && json.ResponseMetadata) || {};
  const err = meta.Error || (json && json.error);
  if (!res.ok || err) {
    const code = (err && (err.Code || err.code)) || `HTTP ${res.status}`;
    const message = (err && (err.Message || err.message)) || text.slice(0, 200);
    throw new Error(`${action} 失败 [${code}] ${message}`);
  }
  return json;
}

export { HOST, REGION, SERVICE, ALGORITHM };
