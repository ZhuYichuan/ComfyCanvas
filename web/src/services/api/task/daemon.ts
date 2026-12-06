import { resolveModelChannel, useConfigStore, type ModelChannel } from "@/stores/use-config-store";
import { isUnsettledPhase, useTaskStore, type TaskItemRecord } from "@/stores/canvas/use-task-store";
import { taskEngine } from "./engine";
import { getTaskDriver } from "./registry";
import { normalizeComputeHostUrl } from "./types";
import { getCrossTabCoordinator } from "./cross-tab";
import { TaskExecutionError } from "./errors";

/**
 * 根常驻任务守护进程 (TaskDaemon)
 * 在系统启动时初始化并常驻在后台，脱离具体画布生命周期，负责：
 * 1. 冷启动自检：先恢复已派发在途任务 (dispatchedBaseUrl + remoteJobId)，再续排本地队列
 * 2. 持续守护心跳：每 15 秒探测 network 暂停主机是否恢复在线（尊重 manual 暂停），并推动排队任务
 * 3. 跨标签页同步订阅：接收其他标签页状态更新并同步刷新持久化状态
 */
export class TaskDaemon {
    private isRunning = false;
    private checkTimer: ReturnType<typeof setInterval> | null = null;
    private inFlightProbes = new Set<string>();
    private unsubscribeSync: (() => void) | null = null;

    /**
     * 启动常驻后台守护服务
     */
    start(): void {
        if (this.isRunning) return;
        this.isRunning = true;

        this.unsubscribeSync = getCrossTabCoordinator().subscribeStoreUpdate(() => {
            void useTaskStore.persist?.rehydrate?.();
        });

        // 首次启动执行冷启动探活自愈
        void this.coldStart();

        // 启动后台定时心跳守护 (每 15 秒扫描一次)
        this.checkTimer = setInterval(() => {
            if (this.isRunning) {
                void this.sweepAndPumpAllHosts();
            }
        }, 15000);
    }

    /**
     * 停止守护服务
     */
    stop(): void {
        this.isRunning = false;
        if (this.checkTimer) {
            clearInterval(this.checkTimer);
            this.checkTimer = null;
        }
        if (this.unsubscribeSync) {
            this.unsubscribeSync();
            this.unsubscribeSync = null;
        }
        this.inFlightProbes.clear();
    }

    /**
     * 获取当前守护进程运行状态
     */
    isActive(): boolean {
        return this.isRunning;
    }

    /**
     * 冷启动探活自愈：等待 store 水合完成后，先恢复在途任务再排水本地队列
     */
    async coldStart(): Promise<void> {
        this.isRunning = true;
        let attempts = 0;
        while (!useTaskStore.getState().hydrated && attempts < 15) {
            await new Promise((r) => setTimeout(r, 100));
            attempts++;
        }

        await this.sweepAndPumpAllHosts();
    }

    private resolveChannelForHost(hostUrl: string, record?: TaskItemRecord): ModelChannel | undefined {
        const normalized = normalizeComputeHostUrl(hostUrl);
        const channels = useConfigStore.getState().config.channels || [];
        if (record?.channelId) {
            const byId = channels.find((c) => c.id === record.channelId);
            if (byId) return byId;
        }
        const byHost = channels.find(
            (c) => normalizeComputeHostUrl(c.comfyuiProxyUrl || c.baseUrl) === normalized,
        );
        if (byHost) return byHost;

        const fallback = resolveModelChannel(useConfigStore.getState().config);
        if (fallback && normalizeComputeHostUrl(fallback.comfyuiProxyUrl || fallback.baseUrl) === normalized) {
            return fallback;
        }
        if (normalized) {
            return {
                id: record?.channelId || "daemon-host",
                name: record?.channelName || "ComfyUI",
                baseUrl: record?.dispatchedBaseUrl || normalized,
                apiKey: "",
                apiFormat: "comfyui",
                models: [],
            };
        }
        return fallback;
    }

    /**
     * 兼容保留方法名
     */
    async sweepUnsettledTasks(): Promise<void> {
        await this.sweepAndPumpAllHosts();
    }

    /**
     * 全主机巡检与自愈调度：
     * Phase A: 探活 network 暂停的主机（绝不自动恢复 manual 暂停）
     * Phase B: 恢复已在途的 pending/running 任务（优先于同主机排队）
     * Phase C: 唤醒非暂停主机的本地串行泵消费 queued 任务
     */
    async sweepAndPumpAllHosts(): Promise<void> {
        const state = useTaskStore.getState();
        const records = Object.values(state.taskRecords);

        // Phase A: 探活因网络原因暂停的主机
        const pausedNetworkHosts = Object.values(state.hostQueues).filter(
            (h) => h.paused && h.pauseReason === "network",
        );
        await Promise.allSettled(
            pausedNetworkHosts.map(async (hostStatus) => {
                const sampleRecord = records.find(
                    (r) =>
                        isUnsettledPhase(r.snapshot.phase) &&
                        normalizeComputeHostUrl(r.hostUrl) === hostStatus.hostUrl,
                );
                const channel = this.resolveChannelForHost(hostStatus.hostUrl, sampleRecord);
                if (!channel) return;
                const driver = getTaskDriver(channel.apiFormat || "comfyui");
                const healthy = driver.checkHealth ? await driver.checkHealth(channel).catch(() => false) : false;
                if (healthy) {
                    useTaskStore.getState().setHostPaused(hostStatus.hostUrl, false);
                }
            }),
        );

        // 重新读取最新主机与任务状态
        const latestState = useTaskStore.getState();
        const latestRecords = Object.values(latestState.taskRecords);

        // 按 Compute Host 聚合在途任务与排队主机
        const hostsToPump = new Set<string>();
        const inFlightByHost = new Map<string, TaskItemRecord[]>();

        for (const rec of latestRecords) {
            const phase = rec.snapshot?.phase;
            if (!isUnsettledPhase(phase)) continue;
            const hostUrl =
                normalizeComputeHostUrl(rec.hostUrl || rec.dispatchedBaseUrl) ||
                normalizeComputeHostUrl(
                    resolveModelChannel(useConfigStore.getState().config)?.comfyuiProxyUrl ||
                        resolveModelChannel(useConfigStore.getState().config)?.baseUrl,
                );
            if (!hostUrl) continue;

            if (phase === "queued") {
                hostsToPump.add(hostUrl);
            } else if (phase === "pending" || phase === "running") {
                const list = inFlightByHost.get(hostUrl) || [];
                list.push(rec);
                inFlightByHost.set(hostUrl, list);
                hostsToPump.add(hostUrl);
            }
        }

        // Phase B: 按主机加跨标签页锁恢复在途任务
        await Promise.allSettled(
            Array.from(inFlightByHost.entries()).map(async ([hostUrl, hostRecords]) => {
                if (latestState.hostQueues[hostUrl]?.paused) return;
                await getCrossTabCoordinator().withHostLock(hostUrl, async () => {
                    for (const record of hostRecords) {
                        const channel = this.resolveChannelForHost(hostUrl, record);
                        if (channel) {
                            await this.recoverTask(record, channel);
                        }
                    }
                });
            }),
        );

        // Phase C: 为所有有排队任务的未暂停主机启动串行调度泵
        const finalState = useTaskStore.getState();
        await Promise.allSettled(
            Array.from(hostsToPump).map(async (hostUrl) => {
                if (finalState.hostQueues[hostUrl]?.paused) return;
                await taskEngine.pumpHost(hostUrl);
            }),
        );
    }

    /**
     * 恢复单个在途任务
     */
    async recoverTask(record: TaskItemRecord, channel: ModelChannel): Promise<void> {
        const taskId = record.taskId;
        if (this.inFlightProbes.has(taskId)) return;

        this.inFlightProbes.add(taskId);
        try {
            await taskEngine.recoverInFlightTask(record, channel);
        } catch (err) {
            if (err instanceof TaskExecutionError && err.category === "network") {
                const hostUrl = normalizeComputeHostUrl(record.hostUrl || record.dispatchedBaseUrl);
                if (hostUrl) {
                    useTaskStore.getState().setHostPaused(hostUrl, true, "network", err.message);
                }
                return;
            }
            const isCancelled =
                (err instanceof TaskExecutionError && err.category === "cancelled") ||
                (err instanceof Error && err.message.includes("取消"));
            const isLost =
                (err instanceof TaskExecutionError && err.category === "lost") ||
                (err instanceof Error && err.message.includes("丢失"));
            const phase = isCancelled ? "cancelled" : isLost ? "lost" : "error";
            const errorMsg = err instanceof Error ? err.message : String(err);

            useTaskStore.getState().setTaskSnapshot(
                taskId,
                {
                    jobId: taskId,
                    remoteJobId: record.remoteJobId,
                    phase,
                    error: errorMsg,
                },
                record.nodeId,
            );
        } finally {
            this.inFlightProbes.delete(taskId);
        }
    }
}

export const taskDaemon = new TaskDaemon();
