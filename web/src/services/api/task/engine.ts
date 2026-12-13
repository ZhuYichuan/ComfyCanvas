import { nanoid } from "nanoid";
import { resolveModelChannel, useConfigStore, type AiConfig, type ModelChannel } from "@/stores/use-config-store";
import type { WorkflowModelProfile } from "../models/types";
import {
    BUILTIN_IMAGE_WORKFLOW_MODELS,
    BUILTIN_VIDEO_WORKFLOW_MODELS,
    BUILTIN_TEXT_WORKFLOW_MODELS,
    BUILTIN_AUDIO_WORKFLOW_MODELS_LIST,
    getModelProfile,
    validateModelExecution,
} from "../models";
import { getTaskDriver } from "./registry";
import { TaskExecutionError } from "./errors";
import {
    normalizeComputeHostUrl,
    type FrozenTaskPayload,
    type TaskPollOptions,
    type TaskResourceReference,
    type TaskSnapshot,
    type TaskSubmissionParams,
    type TaskSubmitOptions,
} from "./types";
import { isTerminalPhase, isUnsettledPhase, useTaskStore, type TaskItemRecord } from "@/stores/canvas/use-task-store";
import { resumeTask } from "./resume";
import { getCrossTabCoordinator } from "./cross-tab";
import { uploadImage } from "@/services/image-storage";
import { uploadMediaFile } from "@/services/file-storage";
import { JOB_TIMEOUT_MS } from "../comfyui";
import { assertLightccChannelReady, LightccChannelUnavailableError, useLightccStore } from "@/stores/use-lightcc-store";

export interface TaskEngineMetadata {
    nodeTitle?: string;
    nodeType?: "image" | "video" | "text" | "audio" | string;
    modelName?: string;
    promptDigest?: string;
    projectId?: string;
    projectTitle?: string;
    slotId?: string;
}

export interface SubmitNodeTaskParams {
    nodeId: string;
    slotId?: string;
    disallowDuplicateSlot?: boolean;
    config: AiConfig;
    prompt: string;
    mode?: "image" | "video" | "text" | "audio" | string;
    size?: { width: number; height: number; aspectRatio?: string };
    seed?: number;
    count?: number;
    duration?: number;
    references?: TaskResourceReference[];
    customParams?: Record<string, unknown>;
    options?: TaskSubmitOptions;
    metadata?: TaskEngineMetadata;
    profile?: WorkflowModelProfile;
    channelId?: string;
}

export interface SubmitTaskRequest {
    nodeId: string;
    slotId?: string;
    disallowDuplicateSlot?: boolean;
    profile: WorkflowModelProfile;
    params: TaskSubmissionParams;
    channel: ModelChannel;
    options?: TaskSubmitOptions;
    metadata?: TaskEngineMetadata;
}

function resolveChannelBaseUrl(channel: ModelChannel): string {
    return (channel.comfyuiProxyUrl || channel.baseUrl || "http://127.0.0.1:8188").trim().replace(/\/+$/, "");
}

function stripInlineDataUrls(references?: TaskResourceReference[]): TaskResourceReference[] | undefined {
    if (!references?.length) return references;
    return references.map((ref) => {
        if (ref.storageKey && ref.dataUrl) {
            const { dataUrl: _omit, ...rest } = ref;
            return rest;
        }
        return ref;
    });
}

export class TaskEngine {
    private activeControllers = new Map<string, AbortController>();
    private activeHostPumps = new Set<string>();
    private channelFallbacks = new Map<string, ModelChannel>();
    private progressCallbacks = new Map<string, (snapshot: TaskSnapshot) => void>();

    /**
     * 同步校验、冻结入参并将任务写入本地 Compute Host 队列（立即返回本地 Task ID，不阻塞远端执行）
     */
    enqueueTask(req: SubmitTaskRequest): TaskItemRecord {
        const { nodeId, profile, params, channel, options } = req;
        const slotId = req.slotId ?? req.metadata?.slotId;

        // 1. 模型 DSL 约束前置强校验 (Fail-loud)
        const references = params.references || [];
        const imageCount = references.filter((r) => r.type === "image").length;
        const videoCount = references.filter((r) => r.type === "video").length;
        const audioCount = references.filter((r) => r.type === "audio").length;

        const promptLimit = profile.capabilityConfig?.references?.promptMaxChars;
        if (promptLimit && params.prompt && params.prompt.length > promptLimit) {
            throw new TaskExecutionError(
                `提示词长度 (${params.prompt.length}) 超出模型上限 (${promptLimit})`,
                "execution_failed",
            );
        }

        validateModelExecution(profile, {
            imagesCount: imageCount,
            videosCount: videoCount,
            audiosCount: audioCount,
            size: params.size ? `${params.size.width}x${params.size.height}` : undefined,
            duration: params.duration,
        });

        // 2. 原地槽位防重复入队检查
        if (req.disallowDuplicateSlot) {
            const existing = useTaskStore.getState().getTasksByNodeId(nodeId);
            const conflict = existing.find(
                (rec) =>
                    isUnsettledPhase(rec.snapshot.phase) &&
                    (slotId ? rec.slotId === slotId : !rec.slotId),
            );
            if (conflict) {
                throw new TaskExecutionError("当前节点槽位已有任务在排队或进行中，请等待完成或先取消", "execution_failed");
            }
        }

        // 2.5 LightCC 受管渠道实例状态前置校验（Fail-loud，绝不静默开机扣费）
        try {
            assertLightccChannelReady(channel, useLightccStore.getState().applications);
        } catch (err) {
            if (err instanceof LightccChannelUnavailableError) {
                useLightccStore.getState().notifyBlockedSubmission(err);
                throw new TaskExecutionError(err.message, "execution_failed");
            }
            throw err;
        }

        // 3. 确定物理 Compute Host 键并冻结轻量载荷
        const rawBaseUrl = resolveChannelBaseUrl(channel);
        const hostUrl = normalizeComputeHostUrl(rawBaseUrl);
        if (!hostUrl) {
            throw new TaskExecutionError("未配置有效的算力主机地址", "execution_failed");
        }

        const taskId = nanoid();
        const frozenPayload: FrozenTaskPayload = {
            profileId: profile.id,
            profile,
            mode: req.metadata?.nodeType || profile.capability,
            params: {
                ...params,
                references: stripInlineDataUrls(params.references),
            },
        };

        this.channelFallbacks.set(taskId, channel);
        if (options?.onProgress) {
            this.progressCallbacks.set(taskId, options.onProgress);
        }

        const initialSnapshot: TaskSnapshot = {
            jobId: taskId,
            phase: "queued",
            queuePosition: 1,
        };

        useTaskStore.getState().enqueueTaskRecord({
            taskId,
            nodeId,
            slotId,
            projectId: req.metadata?.projectId,
            projectTitle: req.metadata?.projectTitle,
            channelId: channel.id,
            channelName: channel.name,
            hostUrl,
            payload: frozenPayload,
            nodeTitle: req.metadata?.nodeTitle,
            nodeType: req.metadata?.nodeType || profile.capability,
            modelName: req.metadata?.modelName || profile.name,
            promptDigest: req.metadata?.promptDigest || (params.prompt ? params.prompt.slice(0, 60) : undefined),
            createdAt: Date.now(),
            snapshot: initialSnapshot,
        });

        const record = useTaskStore.getState().getTaskRecord(taskId)!;
        options?.onProgress?.(record.snapshot);
        getCrossTabCoordinator().broadcastStoreUpdate();

        // 若外部 signal 在入队后立刻中止，则级联取消
        if (options?.signal) {
            if (options.signal.aborted) {
                void this.cancelTask(taskId, channel);
            } else {
                options.signal.addEventListener(
                    "abort",
                    () => {
                        void this.cancelTask(taskId, channel);
                    },
                    { once: true },
                );
            }
        }

        // 4. 异步唤醒目标 Compute Host 串行调度泵（不阻塞当前返回）
        queueMicrotask(() => {
            void this.pumpHost(hostUrl);
        });

        return record;
    }

    /**
     * 画布节点统一入队接缝：自动解析渠道与模型 Profile 后写入本地队列
     */
    enqueueNodeTask(params: SubmitNodeTaskParams): TaskItemRecord {
        const {
            nodeId,
            slotId,
            disallowDuplicateSlot,
            config,
            prompt,
            mode = "image",
            size,
            seed,
            count,
            duration,
            references = [],
            customParams,
            options,
            metadata,
            profile: explicitProfile,
            channelId,
        } = params;

        const customModel =
            metadata?.modelName ||
            (mode === "video"
                ? config.videoModel
                : mode === "audio"
                  ? config.audioModel
                  : mode === "text"
                    ? config.textModel
                    : config.imageModel) ||
            config.model;

        const explicitChannel = channelId ? config.channels?.find((c) => c.id === channelId) : undefined;
        const channel = explicitChannel || resolveModelChannel(config, customModel);
        if (!channel) {
            throw new TaskExecutionError("未找到有效的模型渠道配置", "execution_failed");
        }

        const profile =
            explicitProfile || getModelProfile(customModel) || this.resolveFallbackProfile(mode, customModel);
        if (!profile) {
            throw new TaskExecutionError(`未找到模型 ${customModel || mode} 的能力描述 Profile`, "execution_failed");
        }

        return this.enqueueTask({
            nodeId,
            slotId,
            disallowDuplicateSlot,
            profile,
            params: {
                prompt,
                size,
                seed,
                count,
                duration,
                references,
                customParams,
            },
            channel,
            options,
            metadata: {
                ...metadata,
                nodeTitle: metadata?.nodeTitle,
                nodeType: metadata?.nodeType || mode,
                modelName: metadata?.modelName || profile.name,
                promptDigest: metadata?.promptDigest || (prompt ? prompt.slice(0, 60) : undefined),
            },
        });
    }

    /**
     * 等待指定本地 Task ID 到达终态（兼容旧调用方 await 模式）
     */
    waitForTask(taskId: string, signal?: AbortSignal): Promise<TaskSnapshot> {
        const current = useTaskStore.getState().getTaskSnapshot(taskId);
        if (current && isTerminalPhase(current.phase)) {
            if (current.phase === "error" || current.phase === "cancelled" || current.phase === "lost") {
                const cat = current.phase === "cancelled" ? "cancelled" : current.phase === "lost" ? "lost" : "execution_failed";
                return Promise.reject(new TaskExecutionError(current.error || "任务执行失败", cat, { jobId: taskId }));
            }
            return Promise.resolve(current);
        }

        return new Promise<TaskSnapshot>((resolve, reject) => {
            let settled = false;
            const cleanup = (unsub?: () => void) => {
                if (unsub) unsub();
            };

            const unsub = useTaskStore.subscribe((state) => {
                if (settled) return;
                const snap = state.taskRecords[taskId]?.snapshot;
                if (!snap || !isTerminalPhase(snap.phase)) return;
                settled = true;
                cleanup(unsub);
                if (snap.phase === "success") {
                    resolve(snap);
                } else {
                    const cat =
                        snap.phase === "cancelled" ? "cancelled" : snap.phase === "lost" ? "lost" : "execution_failed";
                    reject(new TaskExecutionError(snap.error || "任务执行失败", cat, { jobId: taskId }));
                }
            });

            if (signal) {
                if (signal.aborted) {
                    settled = true;
                    cleanup(unsub);
                    reject(new TaskExecutionError("任务已被中断取消", "cancelled", { jobId: taskId }));
                    return;
                }
                signal.addEventListener(
                    "abort",
                    () => {
                        if (settled) return;
                        settled = true;
                        cleanup(unsub);
                        reject(new TaskExecutionError("任务已被中断取消", "cancelled", { jobId: taskId }));
                    },
                    { once: true },
                );
            }
        });
    }

    /**
     * 入队并等待结果（保留给同步工作台或单元测试使用的兼容方法）
     */
    async submitTask(req: SubmitTaskRequest): Promise<TaskSnapshot> {
        const record = this.enqueueTask(req);
        return this.waitForTask(record.taskId, req.options?.signal);
    }

    async submitNodeTask(params: SubmitNodeTaskParams): Promise<TaskSnapshot> {
        const record = this.enqueueNodeTask(params);
        return this.waitForTask(record.taskId, params.options?.signal);
    }

    /**
     * 核心按物理 Compute Host 串行调度泵 (concurrency = 1 per hostUrl, 跨标签页互斥)
     */
    async pumpHost(hostUrl: string): Promise<void> {
        const normalizedHost = normalizeComputeHostUrl(hostUrl);
        if (!normalizedHost) return;
        if (this.activeHostPumps.has(normalizedHost)) return;

        this.activeHostPumps.add(normalizedHost);
        try {
            await getCrossTabCoordinator().withHostLock(normalizedHost, async () => {
                while (true) {
                    const store = useTaskStore.getState();
                    // 1. 主机暂停时停止派发
                    if (store.hostQueues[normalizedHost]?.paused) {
                        break;
                    }

                    // 2. 同一主机若已有正在执行的远端任务，严禁再发第二个
                    const inFlight = store.getInFlightTaskForHost(normalizedHost);
                    if (inFlight) {
                        break;
                    }

                    // 3. 取该主机 FIFO 队首待派发任务
                    const nextTask = store.getNextQueuedTaskForHost(normalizedHost);
                    if (!nextTask) {
                        break;
                    }

                    await this.executeQueuedTask(nextTask, normalizedHost);
                    getCrossTabCoordinator().broadcastStoreUpdate();
                }
            });
        } finally {
            this.activeHostPumps.delete(normalizedHost);
        }
    }

    private resolveChannelForDispatch(record: TaskItemRecord): ModelChannel | undefined {
        const fallback = this.channelFallbacks.get(record.taskId);
        const channels = useConfigStore.getState().config.channels || [];
        const liveChannel = record.channelId ? channels.find((c) => c.id === record.channelId) : undefined;
        if (liveChannel) return liveChannel;
        if (fallback) return fallback;
        if (record.hostUrl) {
            return {
                id: record.channelId || "recovered-channel",
                name: record.channelName || "ComfyUI",
                baseUrl: record.dispatchedBaseUrl || record.hostUrl,
                apiKey: "",
                apiFormat: "comfyui",
                models: [],
            };
        }
        return undefined;
    }

    private async executeQueuedTask(record: TaskItemRecord, hostUrl: string): Promise<void> {
        const taskId = record.taskId;
        const payload = record.payload;
        const channel = this.resolveChannelForDispatch(record);
        const profile =
            payload?.profile ||
            (payload?.profileId ? getModelProfile(payload.profileId) : undefined) ||
            this.resolveFallbackProfile(payload?.mode || record.nodeType || "image", record.modelName);

        if (!channel || !payload || !profile) {
            useTaskStore.getState().setTaskSnapshot(
                taskId,
                {
                    jobId: taskId,
                    phase: "error",
                    error: "任务缺少有效渠道或模型配置，无法派发",
                },
                record.nodeId,
            );
            this.cleanupTaskMaps(taskId);
            return;
        }

        const driver = getTaskDriver(profile.protocol);
        if (!driver || !driver.submitTask) {
            useTaskStore.getState().setTaskSnapshot(
                taskId,
                {
                    jobId: taskId,
                    phase: "error",
                    error: `驱动未实现提交能力: ${profile.protocol}`,
                },
                record.nodeId,
            );
            this.cleanupTaskMaps(taskId);
            return;
        }

        const controller = new AbortController();
        this.activeControllers.set(taskId, controller);
        const onProgress = this.progressCallbacks.get(taskId);

        const dispatchedBaseUrl = resolveChannelBaseUrl(channel);
        const effectiveHostUrl = normalizeComputeHostUrl(dispatchedBaseUrl) || hostUrl;

        // 标记进入 pending 阶段（超时计时器从此时开始算，而非排队入队时刻）
        const pendingSnap: TaskSnapshot = {
            jobId: taskId,
            phase: "pending",
            queuePosition: undefined,
        };
        useTaskStore.getState().setTaskSnapshot(taskId, pendingSnap, record.nodeId);
        onProgress?.(pendingSnap);

        let remoteJobId = "";
        try {
            const submitResult = await driver.submitTask(profile, payload.params, channel, {
                signal: controller.signal,
                onProgress: (snap) => {
                    const mapped: TaskSnapshot = {
                        ...snap,
                        jobId: taskId,
                        remoteJobId: snap.remoteJobId || snap.jobId || remoteJobId || undefined,
                        queuePosition: undefined,
                    };
                    useTaskStore.getState().setTaskSnapshot(taskId, mapped, record.nodeId);
                    onProgress?.(mapped);
                },
            });

            // 若在提交请求返回瞬间用户已经取消了该任务，立即尝试取消远端刚创建的作业
            if (controller.signal.aborted || useTaskStore.getState().getTaskRecord(taskId)?.snapshot.phase === "cancelled") {
                if (submitResult.jobId && driver.cancel) {
                    void driver.cancel(submitResult.jobId, channel).catch(() => undefined);
                }
                return;
            }

            remoteJobId = submitResult.jobId;
            useTaskStore.getState().markTaskDispatched(taskId, remoteJobId, dispatchedBaseUrl);

            const dispatchedSnap: TaskSnapshot = {
                ...(submitResult.initialSnapshot || { jobId: taskId, phase: "pending" }),
                jobId: taskId,
                remoteJobId,
                queuePosition: undefined,
            };
            useTaskStore.getState().setTaskSnapshot(taskId, dispatchedSnap, record.nodeId);
            onProgress?.(dispatchedSnap);

            const polledSnapshot = await driver.poll(remoteJobId, channel, {
                signal: controller.signal,
                deadlineMs: Date.now() + JOB_TIMEOUT_MS,
                onProgress: (snap) => {
                    const mapped: TaskSnapshot = {
                        ...snap,
                        jobId: taskId,
                        remoteJobId,
                        queuePosition: undefined,
                    };
                    useTaskStore.getState().setTaskSnapshot(taskId, mapped, record.nodeId);
                    onProgress?.(mapped);
                },
            });

            const persistedSnapshot = await this.persistSettledArtifacts(polledSnapshot);
            const finalSnapshot: TaskSnapshot = {
                ...persistedSnapshot,
                jobId: taskId,
                remoteJobId,
                queuePosition: undefined,
            };
            useTaskStore.getState().setTaskSnapshot(taskId, finalSnapshot, record.nodeId);
            onProgress?.(finalSnapshot);
            this.cleanupTaskMaps(taskId);
        } catch (err) {
            const taskErr =
                err instanceof TaskExecutionError
                    ? err
                    : new TaskExecutionError(err instanceof Error ? err.message : String(err), "execution_failed", {
                          jobId: remoteJobId || taskId,
                          causeError: err,
                      });

            // 若已被本地主动取消，保持 cancelled
            const currentPhase = useTaskStore.getState().getTaskRecord(taskId)?.snapshot.phase;
            if (currentPhase === "cancelled" || taskErr.category === "cancelled") {
                const cancelledSnap: TaskSnapshot = {
                    jobId: taskId,
                    remoteJobId: remoteJobId || undefined,
                    phase: "cancelled",
                    error: taskErr.message || "任务已被中断取消",
                };
                useTaskStore.getState().setTaskSnapshot(taskId, cancelledSnap, record.nodeId);
                onProgress?.(cancelledSnap);
                this.cleanupTaskMaps(taskId);
                return;
            }

            // 网络断连 / 主机不可达：保护队列后续任务，暂停该 Compute Host
            if (taskErr.category === "network") {
                if (!remoteJobId) {
                    // 还没发到 ComfyUI：同步最新主机键后退回 queued 队首，保留原始 createdAt
                    useTaskStore.getState().updateTaskRecord(taskId, {
                        hostUrl: effectiveHostUrl,
                        startedAt: undefined,
                        snapshot: {
                            jobId: taskId,
                            phase: "queued",
                            error: taskErr.message,
                        },
                    });
                } else {
                    // 已发到 ComfyUI：保持 running 在途状态与 remoteJobId，等恢复后先探活收口
                    useTaskStore.getState().setTaskSnapshot(
                        taskId,
                        {
                            jobId: taskId,
                            remoteJobId,
                            phase: "running",
                            networkRetry: {
                                count: 1,
                                maxRetries: 5,
                                baseUrl: dispatchedBaseUrl,
                                message: taskErr.message,
                            },
                        },
                        record.nodeId,
                    );
                }
                useTaskStore.getState().setHostPaused(effectiveHostUrl, true, "network", taskErr.message);
                if (hostUrl && hostUrl !== effectiveHostUrl) {
                    useTaskStore.getState().setHostPaused(hostUrl, true, "network", taskErr.message);
                }
                return;
            }

            // 单任务执行报错 / 超时 / 丢失：标记当前任务终态，不阻断队列后续任务
            const terminalPhase = taskErr.category === "lost" ? "lost" : "error";
            const errSnap: TaskSnapshot = {
                jobId: taskId,
                remoteJobId: remoteJobId || undefined,
                phase: terminalPhase,
                error: taskErr.message,
            };
            useTaskStore.getState().setTaskSnapshot(taskId, errSnap, record.nodeId);
            onProgress?.(errSnap);
            this.cleanupTaskMaps(taskId);
        } finally {
            this.activeControllers.delete(taskId);
        }
    }

    private cleanupTaskMaps(taskId: string): void {
        this.channelFallbacks.delete(taskId);
        this.progressCallbacks.delete(taskId);
    }

    private resolveFallbackProfile(mode: string, modelName?: string): WorkflowModelProfile {
        const cleanName = modelName?.replace(/^.*::/, "") || "";
        const base =
            mode === "video"
                ? BUILTIN_VIDEO_WORKFLOW_MODELS[0]
                : mode === "audio"
                  ? BUILTIN_AUDIO_WORKFLOW_MODELS_LIST[0]
                  : mode === "text"
                    ? BUILTIN_TEXT_WORKFLOW_MODELS[0]
                    : BUILTIN_IMAGE_WORKFLOW_MODELS[0];
        if (!cleanName) return base;
        return {
            ...base,
            id: cleanName,
            name: cleanName,
        };
    }

    /**
     * 暂停或恢复指定 Compute Host 的队列派发
     */
    pauseHost(hostUrl: string, message?: string): void {
        useTaskStore.getState().setHostPaused(hostUrl, true, "manual", message);
    }

    async resumeHost(hostUrl: string): Promise<void> {
        const normalized = normalizeComputeHostUrl(hostUrl);
        if (!normalized) return;
        useTaskStore.getState().setHostPaused(normalized, false);
        await this.pumpHost(normalized);
    }

    clearQueuedTasksForHost(hostUrl: string): string[] {
        const cancelledIds = useTaskStore.getState().clearQueuedTasksForHost(hostUrl);
        for (const id of cancelledIds) {
            this.cleanupTaskMaps(id);
        }
        return cancelledIds;
    }

    /**
     * 重试任务：支持按本地 taskId 重新入队，或直接传入 SubmitTaskRequest
     */
    async retryTask(reqOrTaskId: SubmitTaskRequest | string): Promise<TaskSnapshot | TaskItemRecord> {
        if (typeof reqOrTaskId !== "string") {
            return this.submitTask(reqOrTaskId);
        }
        const record = useTaskStore.getState().getTaskRecord(reqOrTaskId);
        if (!record || !record.payload) {
            throw new TaskExecutionError("未找到可重试的任务上下文", "execution_failed");
        }
        const channel = this.resolveChannelForDispatch(record);
        if (!channel) {
            throw new TaskExecutionError("未找到原渠道配置，无法重试", "execution_failed");
        }
        const profile =
            record.payload.profile ||
            getModelProfile(record.payload.profileId) ||
            this.resolveFallbackProfile(record.payload.mode || record.nodeType || "image", record.modelName);

        return this.enqueueTask({
            nodeId: record.nodeId,
            slotId: record.slotId,
            profile,
            params: record.payload.params,
            channel,
            metadata: {
                nodeTitle: record.nodeTitle,
                nodeType: record.nodeType,
                modelName: record.modelName,
                promptDigest: record.promptDigest,
                projectId: record.projectId,
                projectTitle: record.projectTitle,
                slotId: record.slotId,
            },
        });
    }

    /**
     * 取消指定任务：queued 任务纯本地移除，pending/running 才向远端发送中断
     */
    async cancelTask(taskId: string, channel?: ModelChannel): Promise<void> {
        const record = useTaskStore.getState().getTaskRecord(taskId);
        const current = useTaskStore.getState().getTaskSnapshot(taskId) || record?.snapshot;
        const nodeId = record?.nodeId;
        const phase = current?.phase;

        if (isTerminalPhase(phase)) return;

        // queued 阶段尚未发送到 ComfyUI：零远端请求，纯本地取消
        if (phase === "queued" && !record?.remoteJobId) {
            useTaskStore.getState().setTaskSnapshot(
                taskId,
                {
                    jobId: taskId,
                    phase: "cancelled",
                    queuePosition: undefined,
                    error: "任务已被中断取消",
                },
                nodeId,
            );
            this.cleanupTaskMaps(taskId);
            return;
        }

        const controller = this.activeControllers.get(taskId);
        if (controller) {
            controller.abort();
            this.activeControllers.delete(taskId);
        }

        const effectiveChannel =
            (record?.dispatchedBaseUrl
                ? {
                      ...(channel || this.resolveChannelForDispatch(record) || {
                          id: record.channelId || "cancel-ch",
                          name: record.channelName || "ComfyUI",
                          baseUrl: record.dispatchedBaseUrl,
                          apiKey: "",
                          apiFormat: "comfyui" as const,
                          models: [],
                      }),
                      baseUrl: record.dispatchedBaseUrl,
                      comfyuiProxyUrl: record.dispatchedBaseUrl,
                  }
                : channel || (record ? this.resolveChannelForDispatch(record) : undefined));

        const remoteId = record?.remoteJobId || current?.remoteJobId;
        if (remoteId && effectiveChannel) {
            const driver = getTaskDriver(effectiveChannel.apiFormat || "comfyui");
            if (driver?.cancel) {
                try {
                    await driver.cancel(remoteId, effectiveChannel);
                } catch {
                    // Best-effort cancel
                }
            }
        }

        useTaskStore.getState().setTaskSnapshot(
            taskId,
            {
                ...(current || { jobId: taskId }),
                jobId: taskId,
                remoteJobId: remoteId,
                phase: "cancelled",
                error: "任务已被中断取消",
            },
            nodeId,
        );
        this.cleanupTaskMaps(taskId);

        if (record?.hostUrl) {
            queueMicrotask(() => {
                void this.pumpHost(record.hostUrl!);
            });
        }
    }

    /**
     * 级联取消节点名下全部未决任务 (1:N：先取消 queued 防止补位，再取消运行中任务)
     */
    async cancelTasksByNodeId(nodeId: string, channel?: ModelChannel): Promise<void> {
        const records = useTaskStore.getState().getTasksByNodeId(nodeId);
        const unsettled = records.filter((r) => isUnsettledPhase(r.snapshot.phase));
        if (!unsettled.length) return;

        const queued = unsettled.filter((r) => r.snapshot.phase === "queued");
        const active = unsettled.filter((r) => r.snapshot.phase !== "queued");

        for (const rec of queued) {
            await this.cancelTask(rec.taskId, channel);
        }
        await Promise.allSettled(active.map((rec) => this.cancelTask(rec.taskId, channel)));
    }

    async cancelTaskByNodeId(nodeId: string, channel?: ModelChannel): Promise<void> {
        await this.cancelTasksByNodeId(nodeId, channel);
    }

    /**
     * 批量取消所有活跃与排队任务
     */
    async cancelAllTasks(channel?: ModelChannel): Promise<void> {
        const records = Object.values(useTaskStore.getState().taskRecords);
        const queued = records.filter((r) => r.snapshot?.phase === "queued");
        const active = records.filter((r) => r.snapshot?.phase === "pending" || r.snapshot?.phase === "running");

        for (const rec of queued) {
            await this.cancelTask(rec.taskId, channel);
        }
        await Promise.allSettled(active.map((rec) => this.cancelTask(rec.taskId, channel)));
    }

    /**
     * 恢复已派发的在途任务（由 TaskDaemon 在冷启动或网络恢复后调用）
     */
    async recoverInFlightTask(record: TaskItemRecord, channelOverride?: ModelChannel): Promise<TaskSnapshot> {
        const taskId = record.taskId;
        const remoteId = record.remoteJobId || record.snapshot.remoteJobId;
        const baseChannel = channelOverride || this.resolveChannelForDispatch(record);
        if (!baseChannel) {
            throw new TaskExecutionError("未找到原渠道配置，无法恢复任务", "execution_failed", { jobId: taskId });
        }

        const effectiveChannel: ModelChannel = record.dispatchedBaseUrl
            ? {
                  ...baseChannel,
                  baseUrl: record.dispatchedBaseUrl,
                  comfyuiProxyUrl: record.dispatchedBaseUrl,
              }
            : baseChannel;

        if (!remoteId) {
            // 尚未拿到 remoteJobId 的孤儿 pending 任务：退回 queued 等待重新派发
            const revertedSnap: TaskSnapshot = { jobId: taskId, phase: "queued" };
            useTaskStore.getState().updateTaskRecord(taskId, {
                startedAt: undefined,
                snapshot: revertedSnap,
            });
            return revertedSnap;
        }

        const rawSnapshot = await resumeTask(remoteId, effectiveChannel, {
            onProgress: (snap) => {
                useTaskStore.getState().setTaskSnapshot(
                    taskId,
                    {
                        ...snap,
                        jobId: taskId,
                        remoteJobId: remoteId,
                        queuePosition: undefined,
                    },
                    record.nodeId,
                );
            },
        });
        const persisted = await this.persistSettledArtifacts(rawSnapshot);
        const finalSnap: TaskSnapshot = {
            ...persisted,
            jobId: taskId,
            remoteJobId: remoteId,
            queuePosition: undefined,
        };
        useTaskStore.getState().setTaskSnapshot(taskId, finalSnap, record.nodeId);
        this.cleanupTaskMaps(taskId);
        return finalSnap;
    }

    /**
     * 批量接续恢复一组任务（保留向后兼容）
     */
    async resumeTasks(
        items: Array<{ jobId: string; nodeId: string; channel: ModelChannel; options?: TaskPollOptions }>,
    ): Promise<TaskSnapshot[]> {
        return Promise.all(items.map((item) => this.resumeTask(item.jobId, item.nodeId, item.channel, item.options)));
    }

    /**
     * 接续刷新恢复指定任务
     */
    async resumeTask(
        jobId: string,
        nodeId: string,
        channel: ModelChannel,
        options?: TaskPollOptions,
    ): Promise<TaskSnapshot> {
        const record = useTaskStore.getState().getTaskRecord(jobId);
        const queryId = record?.remoteJobId || jobId;
        const effectiveChannel: ModelChannel = record?.dispatchedBaseUrl
            ? {
                  ...channel,
                  baseUrl: record.dispatchedBaseUrl,
                  comfyuiProxyUrl: record.dispatchedBaseUrl,
              }
            : channel;

        const rawSnapshot = await resumeTask(queryId, effectiveChannel, {
            ...options,
            onProgress: (snap) => {
                const mapped: TaskSnapshot = { ...snap, jobId, remoteJobId: queryId };
                useTaskStore.getState().setTaskSnapshot(jobId, mapped, nodeId);
                options?.onProgress?.(mapped);
            },
        });
        const persisted = await this.persistSettledArtifacts(rawSnapshot);
        const finalSnap: TaskSnapshot = { ...persisted, jobId, remoteJobId: queryId };
        useTaskStore.getState().setTaskSnapshot(jobId, finalSnap, nodeId);
        return finalSnap;
    }

    /**
     * 自动将远端生成的二进制产物拉取并持久化至本地 IndexedDB
     */
    async persistSettledArtifacts(snapshot: TaskSnapshot): Promise<TaskSnapshot> {
        if (snapshot.phase !== "success" || !snapshot.artifacts?.length) {
            return snapshot;
        }

        const settledArtifacts = await Promise.all(
            snapshot.artifacts.map(async (artifact) => {
                try {
                    if (artifact.type === "image" && artifact.url && !artifact.storageKey && !artifact.assetId) {
                        const uploaded = await uploadImage(artifact.url);
                        return {
                            ...artifact,
                            url: uploaded.url,
                            assetId: uploaded.storageKey,
                            storageKey: uploaded.storageKey,
                            width: artifact.width || uploaded.width,
                            height: artifact.height || uploaded.height,
                        };
                    }
                    if (
                        (artifact.type === "video" || artifact.type === "audio") &&
                        artifact.url &&
                        !artifact.storageKey &&
                        !artifact.assetId
                    ) {
                        const uploaded = await uploadMediaFile(artifact.url, artifact.type);
                        return {
                            ...artifact,
                            url: uploaded.url,
                            assetId: uploaded.storageKey,
                            storageKey: uploaded.storageKey,
                        };
                    }
                } catch {
                    // Fall back to original artifact if upload fails (e.g. offline test environment)
                }
                return artifact;
            }),
        );

        return {
            ...snapshot,
            artifacts: settledArtifacts,
        };
    }

    /**
     * 认领任务结果 (Claim settled task artifact)
     */
    claimTaskResult(jobId: string): TaskSnapshot | undefined {
        return useTaskStore.getState().getTaskSnapshot(jobId);
    }

    /**
     * 通过节点 ID 认领任务结果
     */
    claimTaskResultByNodeId(nodeId: string): TaskSnapshot | undefined {
        return useTaskStore.getState().getTaskByNodeId(nodeId);
    }
}

export const taskEngine = new TaskEngine();
