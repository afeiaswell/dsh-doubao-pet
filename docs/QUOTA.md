# 火山引擎额度：为什么需要 AK/SK

## 一句话

**ARK API Key 读不到额度**——额度在**控制面**，只认 V4 签名（AK/SK）。这是产品边界，不是插件缺陷。

## 实测证据（2026-12）

| 探测 | 结果 |
|---|---|
| `GET /api/v3/usage`、`/quota`、`/subscription`、`/account/usage` | 全部 **404** |
| `GET /api/plan/v3/usage` 等 10 个候选 | 全部 **404** |
| 真实生成请求的响应头 | 只有 `x-request-id` 等，**无任何 rate-limit / quota 字段** |
| 响应体 | 只返回 `error`（额度到顶时是 429，且不说剩多少） |
| 用两把 key × 4 种鉴权头 × 17 个路径 × 2 个网关穷举 | **无任何可用端点** |
| `POST /?Action=GetAFPUsage` 带 `Authorization: Bearer <ark-key>` | **400 InvalidAuthorization** |

控制面契约里写死了：

```json
"security": [{ "VolcSignatureV4": [] }],
"securitySchemes": {
  "VolcSignatureV4": { "description": "Volcano Engine V4 signature using AK/SK" }
}
```

## 两套凭据不是一回事

| | ARK API Key（`ark-…`） | AK/SK（AccessKey + SecretKey） |
|---|---|---|
| 归属 | 方舟**数据面**令牌 | 火山引擎**云账号 IAM 凭据** |
| 用途 | 调 `/api/v3/images/generations` 等推理接口 | 调**控制面** OpenAPI，用 V4 签名 |
| 能否互相推导 | ❌ 不能 | ❌ 不能 |
| 有效期 | 长期（可吊销） | 长期（可吊销/轮换），**不依赖浏览器登录** |

## 怎么配（一次性）

1. 打开 https://console.volcengine.com/iam/keymanage/
2. **新建密钥** → 拿到 `AccessKey ID`（`AK…`）与 `Secret Access Key`（只显示一次）
3. 打开桌宠控制台 → 「火山引擎生图」→ 填 AccessKey / SecretKey → **保存并验证**

之后永久免登录。建议用**只读子账号**的 AK/SK：额度查询只需要
`GetAFPUsage`（读额度）与 `GetUsageDetails`（读明细）。

## 插件用到的控制面接口

签名：`lib/volc-sign.js`（HMAC-SHA256，零依赖）；Host `ark.cn-beijing.volcengineapi.com`。

| Action | 用途 | 返回 |
|---|---|---|
| `GetAFPUsage` | 套餐额度（**不用请求参数**） | `PlanType` + `AFPFiveHour` / `AFPDaily` / `AFPWeekly` / `AFPMonthly`，每窗口 `Quota`/`Used`/`ResetTime`/`SubscribeTime` |
| `GetUsageDetails` | 用量明细（按 `Day`/`Hour` 聚合，可按模型过滤） | `Details[]` |

插件把它们归一化成：

```json
{
  "available": true,
  "planType": "Medium",
  "windows": {
    "fiveHour": { "used": 0,     "total": 10000,  "percent": 0,     "resetAt": "…" },
    "daily":    { "used": 120,   "total": 4000,   "percent": 3,     "resetAt": "…" },
    "weekly":   { "used": 0,     "total": 35000,  "percent": 0,     "resetAt": "…" },
    "monthly":  { "used": 21720, "total": 100000, "percent": 21.72, "resetAt": "…" }
  },
  "source": "afp"
}
```

## 安全约定

- AK/SK 只进 DSH credentials（`VOLC_ACCESS_KEY` / `VOLC_SECRET_KEY`），**不写配置文件、不回显、不进日志**
- `/api/status` 只暴露 `akSkConfigured` 与 AccessKey 尾号
- 接口返回与日志里都不含 SecretKey
- 想撤销：面板点「清除」，或到控制台禁用该密钥

## 故障排查

| 现象 | 原因 |
|---|---|
| `InvalidAuthorization` | AK/SK 不对、被禁用，或不是火山账号的 AK/SK |
| `InvalidParameter.Plan` | 账号没有套餐（纯按量账号没有 AFP 窗口） |
| `未配置 AK/SK` | 额度来源没配；ARK API Key 不参与额度查询 |
| 签名报 `Signature mismatch` | 系统时间偏差过大（V4 签名带 `X-Date`） |
