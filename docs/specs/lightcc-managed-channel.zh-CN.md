# LightCC 云算力渠道自动绑定与内置充值规格说明

## Problem Statement

当前无限画布仅支持用户手动填写 ComfyUI 接入地址。对于使用 LightCC 云端镜像的用户而言，每次使用都需要跳转到 LightCC 官网开机、等待启动、打开应用页复制动态域名、再粘贴回画布渠道配置；余额不足时还需切回官网充值，画完图也容易忘记关机导致持续扣费。这种割裂的流程显著提高了云端算力的上手与日常使用门槛。

## Solution

在系统内将 LightCC 作为首个内置 **Cloud Compute Provider** 接入，采用纯前端 BYOK（用户自带 API Key）浏览器直连架构：

1. 用户只需在「配置 → 渠道」中填入自己的 LightCC API Key，即可在应用内查看 **Compute Balance**（余额、代金券、算力点）并直接发起微信扫码 / 支付宝余额充值。
2. 系统自动拉取用户账号下的 LightCC 实例，支持一键将已有实例绑定为 **Managed Channel**，或在无实例时直接选用官方预装镜像与实时报价卡型一键开机创建并自动绑定。
3. 每个绑定的实例 1:1 映射为一条受管渠道，系统自动将实例的 `appLink` 同步为 **Compute Host** 地址并探测 ComfyUI 就绪状态；下游画布节点、工作流解析与 **TaskEngine** 无需协议层改造。
4. 创建与开机默认提供 2 小时服务端定时关机安全网，并在画布顶部极简工具栏（仅当存在或激活 LightCC **Managed Channel** 时）展示实例状态、余额与快捷关机/充值入口；实例处于关机/销毁等不可用状态时，画布提交生成采用 Fail-loud 拦截并提供「一键开机」入口，绝不静默开机扣费。

## User Stories

1. 作为画布用户，我希望在「配置 → 渠道」中填入我的 LightCC API Key 并立即验证连通性，以便安全地接入自己的 LightCC 算力账号。
2. 作为画布用户，我希望随时看到当前 LightCC 账号的余额、代金券与算力点（**Compute Balance**），以便在开机或生图前掌握资金状况。
3. 作为画布用户，我希望在系统内直接选择常用金额或输入自定义整数金额，通过微信二维码扫码或支付宝跳转完成余额充值，并在支付成功后自动刷新余额，无需离开画布。
4. 作为已有 LightCC 实例的用户，我希望系统自动列出我的所有实例（并标注官方镜像实例），一键绑定为 **Managed Channel**，自动把实例地址同步为 **Compute Host**，省去手动复制粘贴 URL。
5. 作为没有运行中实例的用户，我希望在系统内一键基于官方镜像（默认 `id=75064`，也可折叠切换其他镜像）选择有货 GPU 卡型与计费方式（默认按量计费）、预览实时单价并创建开机，创建完成后自动绑定为 **Managed Channel** 并挂载云端默认工作流。
6. 作为多卡用户，我希望同时绑定多台 LightCC 实例（例如一台跑图、一台跑视频），并让它们与我的本地 ComfyUI 渠道平级共存。
7. 作为云算力用户，我希望实例开机或刷新时，系统自动拉取最新 `appLink`（缺失时用 `applicationLinks` 兜底拼接）并探测 ComfyUI 是否真正就绪，避免实例刚开机尚未启动完 ComfyUI 就误报可用。
8. 作为按量计费用户，我希望每次开机或创建实例时默认附带 2 小时服务端定时关机选项（可切换 1h / 2h / 4h / 不定时），并可随时延长、取消定时或立即关机，防止关闭浏览器后忘记关机持续扣费。
9. 作为画布创作者，我希望在使用 LightCC **Managed Channel** 时，画布顶部极简工具栏能直观展示当前实例状态、剩余定时关机时间和账户余额，并支持一键关机或打开充值，且不破坏画布极简视觉风格。
10. 作为按量计费用户，当我对着一台已关机的 LightCC **Managed Channel** 点击「生成」时，我希望系统立即拦截并明确提示实例已关机，提供「一键开机」按钮由我确认后再开机，而不是静默开机扣费。
11. 作为渠道维护者，我希望在本地删除/解绑一条 **Managed Channel** 时，仅移除本地渠道记录而绝不误删或关停我的云端实例；而当我明确点击独立的「销毁实例」并二次确认时，才真正调用远端销毁接口并清理本地绑定状态。
12. 作为渠道维护者，我希望在清除或更换 LightCC API Key 时，本地已配置的受管渠道和自定义工作流不被删除，仅标记为需重新验证凭据。

## Implementation Decisions

- **纯前端直连与凭据存储**：浏览器直连 `https://api.lightcc.cloud`（已验证支持 CORS 与 `X-Api-Key`），API Key 与账户状态保存在独立 LightCC 状态库（通过 `localforage` 持久化），不经任何项目后端代理。
- **数据模型投影（1:1 Managed Channel）**：在现有渠道模型上扩展可选的云算力绑定元字段（包含提供商标识 `lightcc`、远端实例 `appId`、镜像信息、GPU 规格、最后同步的实例状态与定时关机时间）。每条 **Managed Channel** 仍是标准 ComfyUI 渠道，默认装配云端预设工作流，下游 **TaskEngine**、模型选择器与任务队列零协议改造。
- **地址同步与就绪探活**：开机或刷新实例详情时，优先读取 `openApplicationDetails` 的 `appLink`；若为空则兜底调用 `applicationLinks`（type=3）拼接 `https://{dynamicUrl}.{domainName}`。同步回写到渠道的 `baseUrl` 后，结合 `checkApplicationStatus` 与 ComfyUI 系统探针确认服务就绪。
- **定时关机安全网**：创建或启动实例成功后，若用户未选择「不定时」，自动调用 `openTimedStopApplication` 设置 `yyyy-MM-dd HH:mm:ss` 定时关机时间；刷新实例时同步调用 `viewTimedStopApplication` 展示剩余时间，并提供延长与取消操作。
- **内置余额充值**：首期仅支持 `productType="0"` 余额充值（整数人民币元），支持微信支付（使用 Ant Design 内置二维码组件将 `weixin://` 链接渲染为扫码弹窗）与支付宝支付（打开支付链接），并通过轮询 `checkPaymentStatus`（`PENDING` / `SUCCESS` / `FAILED` / `EXPIRED`）在支付成功后自动刷新 **Compute Balance**。
- **关机态 Fail-loud 拦截**：在任务提交入口前置检查目标渠道是否为 LightCC **Managed Channel** 及其已知实例状态（并在提交前/必要时核对状态）；对非运行中实例抛出明确的领域错误并在画布错误/提示区提供快捷开机或前往配置的操作，严禁静默开机。
- **画布顶部极简状态栏**：遵循画布 UI 极简扁平规范（无边框、无阴影、无胶囊背景、仅轻微 hover 反馈），仅当配置中存在 LightCC **Managed Channel** 且已配置 Key 时展示当前活跃受管实例的状态点、GPU/余额摘要，点击展开轻量浮层进行快捷开机/关机、定时关机调整与充值。
- **安全边界隔离**：本地删除渠道仅解绑本地配置并弹窗提示远端实例保持原状；销毁实例为独立危险动作且强制二次确认；清除 Key 保留本地渠道及自定义工作流。

## Testing Decisions

- **测试原则**：只测试模块的外部可观察行为（HTTP 请求构造、响应解析与错误归一、状态机迁移、渠道绑定与地址同步、提交拦截逻辑），不测试内部私有实现细节或 UI 样式类名。
- **测试接缝（Seams）**：
  1. **LightCC API 客户端接缝**：通过注入/Mock `fetch` 验证认证头 `X-Api-Key`、`code !== 200` 错误抛出、`appLink` 缺失时回退 `applicationLinks` 拼接、定时关机接口（`code === 500` 表示未设置）及支付状态轮询结果解析。
  2. **LightCC 状态与渠道绑定接缝**：验证绑定已有实例生成 1:1 **Managed Channel**（挂载云端默认工作流）、重复绑定复用原渠道并更新 `baseUrl`、本地解绑不触发远端销毁、清除 Key 保留自定义工作流、关机态前置拦截规则。
- **既有参考**：沿用仓库内 Vitest 单元测试风格（如 `web/src/services/api/__tests__/` 与 `web/src/stores/__tests__/` 中的纯行为测试）。

## Out of Scope

- 不支持算力包（`productType="1"`, `productId=11~19`）购买（平台 API 未提供价格/规格查询接口，避免前端硬编码过期价格）。
- 不接入 PayPal 支付展示以外的复杂外币结算逻辑（首期聚焦微信扫码与支付宝）。
- 不接入 LightCC 按量调用 Serverless ComfyUI API（保持原生 ComfyUI 实例直连契约）。
- 不建设服务端账号体系或云端密钥同步。

## Further Notes

- 官方预装镜像默认 `imageId = 75064`（「ComfyUI无限画布」），注册福利链接沿用 `CLOUD_MIRROR_GUIDE.md` 中的推荐入口，方便新用户快速获取 API Key 与体验券。
