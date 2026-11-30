# CHANGELOG

## 0.3.1 — 2026-11-30

修复三个真实问题（均已复现、定位、验证）：

- **浏览器密码管理器自动填充 API Key，导致误报"格式不对"**
  Key 输入框原本是 `type="password"`，Chrome 把它当登录密码框自动填入无关密码，
  提交后被格式校验拒绝。改为 `type="text"` + `-webkit-text-security` 遮罩，并加
  `data-lpignore` / `data-1p-ignore` / `data-bwignore` / `data-form-type="other"`；
  输入时自动剥离空白与换行；新增「清空输入」按钮；服务端 400 附带 `KEY_FORMAT` 与排错提示。
- **输出目录随"最近活跃工作区"漂移，缓存/统计/出图散落在多个项目**
  改为钉住：`config.outDir` → 插件源码所在工作区 → 首次解析结果写入
  `~/.dsh/doubao-pet-state.json`，此后固定。cwd 落在插件包内部时自动上提到工作区根。
- **测试污染钉住状态**
  `test-route-auth` 未传 outDir，会把钉住状态写成插件目录；改用临时目录并清理。

另附：火山引擎额度读取失败的真实原因是 **arkcli 的 SSO 凭据过期**
（`arkcli usage plan` 返回 `CredentialInvalid`），与插件和 API Key 无关；
重新 `arkcli auth login volc-sso` 后恢复。

## 0.3.0 — 参考图生图

- 工具新增 `referenceImages`（数组）与 `image`（单图别名，官方同名字段），合并去重
- Ark 请求体真正携带 `image`：单张为 string、多张为 array；**无参考图时请求体保持字节级不变**
- 输入形态：http(s) URL、`data:image/...;base64,...`、（**仅工具层**）本机绝对路径
- 安全：magic-bytes 判型、单张 ≤10MB / 总量 ≤24MB、HTTP 层禁止本机路径、
  日志与返回值不含 base64、完整 URL 或本地路径
- 模型能力：5.5 / 5.0 pro / 5.0 flash 最多 10 张，4.0 最多 14 张；
  自动选模型时按张数过滤候选，必然失败的请求不发出去
- `route: "local"` 无图片输入通道（`imgforge doubao work` 只收 prompt），
  带参考图返回 `LOCAL_ROUTE_NO_REFERENCE`，不静默降级
- 计费：参考图输入费并入统计（5.0 pro 首张免费、0.02/张；5.5 0.05/张；flash/4.x 免费）

## 0.2.0 — 路由访问控制

- 所有 `/doubao-pet/*` 路由（API、素材、出图结果）只接受 DSH 界面调用：
  启动时生成一次性 token，经 `webServer.tapIndex` 注入已鉴权的 `index.html`，
  客户端从 `<meta>` 取出后随请求发送；缺失或错误一律 **401**
- POST 保留同源校验作为第二道门（跨站 **403**）
- 老版本 DSH 无 `tapIndex` 时退化为同源校验并在宿主日志告警
- 新增 `tools/test-route-auth.mjs` 离线断言

## 0.1.x — 桌宠基础能力

- 桌宠：可拖动、缩放、贴边吸附（边缘留白 0）、点击捏捏、悬浮资费气泡
- 位置/大小/角色/吸附持久化到 localStorage，并同步还原（不闪跳）
- 左右方位镜像：盒子中心在右半边时对 `.dbpet-art` 做 `scaleX(-1)`，按钮不跟着翻
- 控制台三页签：豆包本地生图 / 火山引擎生图 / 外观设置
- 额度：豆包客户端走其自身接口静默读取（347/24000 这类），火山走 `arkcli usage plan`
- 资费：今日张数与现金/折算值，火山按月/周/5h 三段展示
- 生图：`route` 与 `model` 偏好（速度优先 / 质量优先），单次可用 `prefer` 覆盖
- 素材：豆包与 sd娘各三态，按 alpha 并集紧贴裁剪；容器按立绘宽高比渲染
- 市场：`icon-180.png` 与 `screenshots.json`，条目收录于 awesome-dsh-plugin（`ui` 分类）
