# 0006. 按物理算力主机串行本地任务队列与统一调度

- 状态：已采纳
- 日期：2026-12-06

## 背景

本地 ComfyUI（8188）本质上是单卡串行执行器，同一时刻仅执行 1 个工作流。此前系统在用户批量触发或连续生图时直接把所有请求并发推入 ComfyUI `/prompt` 队列，导致：
1. 多个并发请求提前上传重复的参考媒体并在 ComfyUI 远端排队，容易出现排队位次关联漂移、取消误杀和批量槽位 `nodeTaskMap` 互相覆盖；
2. 用户即使配置了多套共享同一台 ComfyUI 地址的渠道，也会对同一张显卡造成并发冲击；
3. 画布部分模态仍绕过 `TaskEngine` 直连底层函数，且同浏览器多标签页缺乏互斥机制。

## 决策

将排队与调度权收归应用自身的 `TaskEngine` 与 `TaskDaemon`，把 ComfyUI 视为纯无状态单任务执行器：
1. **按物理算力主机（Compute Host）串行派发**：以归一化后的物理地址 `baseUrl` 为锁粒度，强制每台 **Compute Host** 同一时刻最多仅有 1 个在途任务（`concurrency = 1`），不同物理主机之间保持真并行；提交时静态绑定目标渠道。
2. **本地持久化队列（Local Queue）与分离标识**：所有生成请求先通过 DSL 强校验，冻结不可变参数与本地 `storageKey` 引用并持久化到 IndexedDB，立即返回本地 **Task ID**（`taskId`）；直到轮到该任务出队时才向 ComfyUI 上传参考资源并换取 **Remote Job ID**（`remoteJobId` / `prompt_id`）。
3. **7 态生命周期与隔离故障策略**：将 `queued`（本地排队，不启动超时计时器）与 `pending`/`running`（远端在途）分离。单任务 `execution_failed` / `cancelled` 自动结算并推进下一个任务；遇到 `network` 错误时，未发出任务退回 `queued`（已发出任务保留 `remoteJobId`），自动暂停该 **Compute Host** 队列保护后续任务，等待 `TaskDaemon` 心跳探活自动恢复或人工继续。
4. **跨标签页互斥（Web Locks + BroadcastChannel）**：通过浏览器原生 `navigator.locks` 按 `hostUrl` 抢占非阻塞排他锁，配合 `BroadcastChannel` 同步状态，确保同浏览器多标签页不会向同一主机重复派发。

## 备选方案与取舍

- **继续依赖 ComfyUI 原生 `/queue` 排队**：实现简单，但远端队列与本地节点/槽位强绑定脆弱，取消与网络异常恢复容易失步，且无法在排队前延迟上传媒体。放弃。
- **按 `channelId` 加锁而非 `baseUrl`**：当两个渠道指向同一台 ComfyUI 机器时仍会并发打满显卡。放弃。
- **自建独立后端调度服务**：违背本项目「无独立后端、浏览器直连 ComfyUI」架构前提。放弃。
- **动态跨主机负载均衡**：不同 ComfyUI 主机上的自定义模型/工作流往往不一致，隐式路由易导致错配；首期坚持提交时静态绑定渠道。
- **派发前强制等待 ComfyUI 外部 `/queue` 完全清空**：若外部（如官方前端）持续有任务，会导致本系统队列无限饥饿；改为只约束本系统每主机 `in-flight = 1`。

## 后果

- 队列位次（`Queue Position`）、超时起点（从派发时刻 `startedAt` 起算）、批量 `1:N` 拆单与删除级联取消均完全在本地可控；
- 取消 `queued` 任务零网络开销；已派发任务仍需记录 `dispatchedBaseUrl` 与 `remoteJobId` 以便断线/刷新后精准探活与取消；
- 所有画布模态必须经过 `TaskEngine` 入队，不再允许绕过队列直连 `/prompt`。
