import type { ModelChannel, WorkflowCategory } from "@/stores/use-config-store";
import { imageToDataUrl } from "@/services/image-storage";
import { resolveMediaUrl } from "@/services/file-storage";
import {
    applyTextBindings,
    applyVideoBindings,
    cancelJob,
    cleanExtractedText,
    downloadComfyuiText,
    extractTextFromJobResponse,
    generateRandomSeed,
    getComfyuiQueueStats,
    pollJobRaw,
    queryComfyuiJobStatus,
    submitJob,
    uploadComfyuiAsset,
    validateVideoToolInputs,
    type ComfyuiWorkflowJson,
    type PollJobResult,
} from "../../comfyui";
import { getWorkflowForModelProfile } from "../../comfyui-default-workflows";
import { dispatchComfyuiModelWorkflow } from "../../models";
import type { WorkflowModelProfile } from "../../models/types";
import { TaskExecutionError } from "../errors";
import type {
    TaskArtifact,
    TaskLifecycleDriver,
    TaskNetworkRetryInfo,
    TaskPhase,
    TaskPollOptions,
    TaskQueryOptions,
    TaskResourceReference,
    TaskSnapshot,
    TaskSubmissionParams,
    TaskSubmitOptions,
} from "../types";

/**
 * 将 ComfyUI 的 outputs 转换为统一的多模态产物 TaskArtifact
 */
export function mapComfyOutputsToArtifacts(
    outputs: PollJobResult["outputs"] | undefined,
    baseUrl: string,
): TaskArtifact[] {
    if (!outputs || !Array.isArray(outputs)) return [];
    const normalizedBaseUrl = baseUrl.replace(/\/+$/, "");

    return outputs.map((out): TaskArtifact => {
        if (out.text !== undefined && out.text !== null) {
            return {
                type: "text",
                text: cleanExtractedText(out.text),
            };
        }

        const isVideo =
            out.type === "video" ||
            Boolean(out.content_type?.startsWith("video/")) ||
            /\.(mp4|webm|mov|avi|mkv)$/i.test(out.filename || "");

        const isAudio =
            out.type === "audio" ||
            Boolean(out.content_type?.startsWith("audio/")) ||
            /\.(mp3|wav|ogg|flac|m4a|aac|opus)$/i.test(out.filename || "");

        let url = out.url || "";
        if (!url) {
            if (out.id?.startsWith("http://") || out.id?.startsWith("https://")) {
                url = out.id;
            } else if (out.id?.startsWith("/view?") || out.id?.startsWith("/api/view?")) {
                url = `${normalizedBaseUrl}${out.id}`;
            } else if (out.filename) {
                const subfolder = out.subfolder || "";
                const itemType =
                    out.output_type || (out.type === "video" || out.type === "audio" ? "output" : out.type) || "output";
                url = `${normalizedBaseUrl}/view?filename=${encodeURIComponent(out.filename)}&subfolder=${encodeURIComponent(subfolder)}&type=${encodeURIComponent(itemType)}`;
            } else {
                url = out.id || "";
            }
        }

        const assetId = out.filename || out.id;

        if (isVideo) {
            return {
                type: "video",
                url,
                assetId,
            };
        }

        if (isAudio) {
            return {
                type: "audio",
                url,
                assetId,
            };
        }

        return {
            type: "image",
            url,
            assetId,
        };
    });
}

/**
 * 将 ComfyUI 底层异常规范映射为领域异常 TaskExecutionError
 */
export function mapComfyErrorToTaskError(error: unknown, jobId: string): TaskExecutionError {
    if (error instanceof TaskExecutionError) {
        return error;
    }

    const name =
        typeof error === "object" && error !== null && "name" in error ? String((error as { name?: unknown }).name) : "";
    const msg = error instanceof Error ? error.message : typeof error === "string" ? error : "未知错误";

    if (name === "ComfyuiNetworkError" || name === "ComfyuiMixedContentError") {
        return new TaskExecutionError(msg, "network", { jobId, causeError: error, isRetryable: true });
    }
    if (name === "ComfyuiTimeoutError") {
        return new TaskExecutionError(msg, "timeout", { jobId, causeError: error, isRetryable: true });
    }
    if (name === "ComfyuiJobCancelledError" || name === "ComfyuiAbortedError") {
        return new TaskExecutionError(msg, "cancelled", { jobId, causeError: error, isRetryable: false });
    }
    if (name === "ComfyuiJobLostError" || name === "ComfyuiJobNotFoundError") {
        return new TaskExecutionError(msg, "lost", { jobId, causeError: error, isRetryable: false });
    }
    if (name === "ComfyuiJobError") {
        return new TaskExecutionError(msg, "execution_failed", { jobId, causeError: error, isRetryable: false });
    }

    // 针对字符串信息的兜底推断
    if (msg.includes("已取消") || msg.toLowerCase().includes("cancelled") || msg.includes("execution_interrupted")) {
        return new TaskExecutionError(msg, "cancelled", { jobId, causeError: error, isRetryable: false });
    }
    if (msg.toLowerCase().includes("timeout") || msg.includes("超时")) {
        return new TaskExecutionError(msg, "timeout", { jobId, causeError: error, isRetryable: true });
    }
    if (
        msg.includes("丢失") ||
        msg.includes("不存在") ||
        msg.toLowerCase().includes("job lost") ||
        msg.toLowerCase().includes("not found")
    ) {
        return new TaskExecutionError(msg, "lost", { jobId, causeError: error, isRetryable: false });
    }
    if (
        msg.includes("无法连接 ComfyUI") ||
        msg.includes("本地网络连接已断开") ||
        msg.includes("Failed to fetch") ||
        msg.includes("Load failed") ||
        msg.includes("NetworkError") ||
        msg.includes("ECONNREFUSED") ||
        msg.includes("MixedContent")
    ) {
        return new TaskExecutionError(msg, "network", { jobId, causeError: error, isRetryable: true });
    }

    return new TaskExecutionError(msg, "execution_failed", { jobId, causeError: error, isRetryable: false });
}

function resolveComfyuiChannelEndpoint(channel: ModelChannel): { baseUrl: string; token?: string } {
    const baseUrl = (channel.comfyuiProxyUrl || channel.baseUrl || "http://127.0.0.1:8188").trim().replace(/\/+$/, "");
    const token = channel.comfyuiProxyToken || channel.apiKey || "";
    return { baseUrl, token };
}

async function hydrateReferenceSource(ref: TaskResourceReference): Promise<string> {
    if (ref.dataUrl) return ref.dataUrl;
    if (ref.type === "video" || ref.type === "audio") {
        const resolved = await resolveMediaUrl(ref.storageKey, ref.url || "");
        if (resolved) return resolved;
    } else if (ref.storageKey || ref.url) {
        const resolved = await imageToDataUrl({
            storageKey: ref.storageKey,
            url: ref.url,
            dataUrl: ref.dataUrl,
        });
        if (resolved) return resolved;
    }
    if (ref.storageKey) {
        throw new TaskExecutionError(`参考资源 ${ref.name || ref.storageKey} 已缺失，无法派发任务`, "execution_failed");
    }
    return ref.url || "";
}

function resolveChannelFallbackWorkflow(
    channel: ModelChannel,
    profile: WorkflowModelProfile,
): { json: Record<string, unknown>; category?: WorkflowCategory } | undefined {
    const cap = profile.capability;
    if (cap === "text" && channel.comfyuiTextWorkflow) return { json: channel.comfyuiTextWorkflow.json, category: "text" };
    if (cap === "audio" && channel.comfyuiAudioWorkflow) return { json: channel.comfyuiAudioWorkflow.json, category: "audio" };
    if (cap === "video") {
        if (profile.category === "frameVideo" && channel.comfyuiFrameVideoWorkflow) {
            return { json: channel.comfyuiFrameVideoWorkflow.json, category: "frameVideo" };
        }
        if (profile.category === "faceRefine" && channel.comfyuiFaceRefineWorkflow) {
            return { json: channel.comfyuiFaceRefineWorkflow.json, category: "faceRefine" };
        }
        if (profile.category === "depthVideo" && channel.comfyuiDepthVideoWorkflow) {
            return { json: channel.comfyuiDepthVideoWorkflow.json, category: "depthVideo" };
        }
        if (channel.comfyuiVideoWorkflow) return { json: channel.comfyuiVideoWorkflow.json, category: "omniVideo" };
    }
    if (cap === "image") {
        if (profile.category === "inpaint" && channel.comfyuiInpaintWorkflow) {
            return { json: channel.comfyuiInpaintWorkflow.json, category: "inpaint" };
        }
        if (profile.category === "i2i" && channel.comfyuiI2iWorkflow) {
            return { json: channel.comfyuiI2iWorkflow.json, category: "i2i" };
        }
        if (channel.comfyuiT2iWorkflow) return { json: channel.comfyuiT2iWorkflow.json, category: "t2i" };
    }
    return undefined;
}

export class ComfyuiTaskDriver implements TaskLifecycleDriver {
    readonly protocol = "comfyui";

    async checkHealth(channel: ModelChannel): Promise<boolean> {
        const { baseUrl, token } = resolveComfyuiChannelEndpoint(channel);
        if (!baseUrl) return false;
        const stats = await getComfyuiQueueStats(baseUrl, token);
        return stats !== null;
    }

    async submitTask(
        profile: WorkflowModelProfile,
        params: TaskSubmissionParams,
        channel: ModelChannel,
        options?: TaskSubmitOptions,
    ): Promise<{ jobId: string; initialSnapshot?: TaskSnapshot }> {
        const { baseUrl, token } = resolveComfyuiChannelEndpoint(channel);

        if (options?.signal?.aborted) {
            throw new TaskExecutionError("任务已被中断取消", "cancelled");
        }

        if (profile.protocol !== "comfyui") {
            throw new TaskExecutionError(
                `不支持的协议类型: ${(profile as { protocol?: string }).protocol}`,
                "execution_failed",
            );
        }

        try {
            // 1. 获取工作流定义：优先按自定义 workflowId 查找，其次渠道模型，再次系统内置与渠道回退
            const requestedWorkflowId =
                typeof params.customParams?.workflowId === "string" ? params.customParams.workflowId : undefined;
            const workflowFromChannelList = requestedWorkflowId
                ? channel?.workflows?.find((w) => w.id === requestedWorkflowId)
                : undefined;
            const channelModel = channel?.models?.find((m) => m.name === profile.name || m.name === profile.id);
            const workflowItem =
                workflowFromChannelList ||
                channelModel?.comfyuiWorkflow ||
                getWorkflowForModelProfile(profile.id) ||
                resolveChannelFallbackWorkflow(channel, profile);

            if (!workflowItem?.json) {
                throw new TaskExecutionError(
                    `未找到模型 ${profile.name || profile.id} 对应的 ComfyUI 工作流`,
                    "execution_failed",
                );
            }

            // 2. 预处理、从本地存储水合并上传参考资源
            const references = params.references || [];
            if (profile.category === "faceRefine" || profile.category === "depthVideo") {
                const imgRefs = references.filter((r) => r.type === "image");
                const vidRefs = references.filter((r) => r.type === "video");
                const audRefs = references.filter((r) => r.type === "audio");
                validateVideoToolInputs(profile.category, {
                    prompt: params.prompt,
                    referenceImages: imgRefs as any,
                    referenceVideos: vidRefs as any,
                    referenceAudios: audRefs as any,
                });
            }

            let assetIds: string[] | undefined;
            let videoAssetIds: string[] | undefined;
            let audioAssetIds: string[] | undefined;
            let maskAssetId: string | undefined;
            let firstFrameAssetId: string | undefined;
            let lastFrameAssetId: string | undefined;

            if (references.length > 0) {
                const uploadedResults = await Promise.all(
                    references.map(async (ref, idx) => {
                        const source = await hydrateReferenceSource(ref);
                        if (!source) return { ref, assetId: "" };
                        const ext = ref.type === "video" ? "mp4" : ref.type === "audio" ? "mp3" : "png";
                        const filename = ref.name || `ref_${ref.type}_${idx + 1}.${ext}`;
                        const assetId = await uploadComfyuiAsset(baseUrl, token, source, filename, options?.signal);
                        return { ref, assetId };
                    }),
                );

                const imageAssets: string[] = [];
                const videoAssets: string[] = [];
                const audioAssets: string[] = [];

                for (const item of uploadedResults) {
                    if (!item.assetId) continue;
                    if (item.ref.type === "image") imageAssets.push(item.assetId);
                    else if (item.ref.type === "video") videoAssets.push(item.assetId);
                    else if (item.ref.type === "audio") audioAssets.push(item.assetId);
                    else if (item.ref.type === "mask") maskAssetId = item.assetId;
                }

                if (profile.category === "frameVideo") {
                    firstFrameAssetId = imageAssets[0];
                    lastFrameAssetId = imageAssets[1];
                } else if (profile.category === "inpaint") {
                    assetIds = imageAssets;
                } else {
                    assetIds = imageAssets.length > 0 ? imageAssets : undefined;
                }

                videoAssetIds = videoAssets.length > 0 ? videoAssets : undefined;
                audioAssetIds = audioAssets.length > 0 ? audioAssets : undefined;
            }

            // 3. 计算 Seed
            const seed = params.seed !== undefined ? params.seed : generateRandomSeed();

            // 4. 解析尺寸
            const width = params.size?.width;
            const height = params.size?.height;

            // 5. 按能力/工作流类型注入参数槽位
            let boundWorkflow: Record<string, unknown>;
            if (profile.capability === "text") {
                boundWorkflow = applyTextBindings(workflowItem.json as ComfyuiWorkflowJson, {
                    prompt: params.prompt,
                    assetId: assetIds?.[0],
                    seed,
                    maxLength:
                        typeof params.customParams?.maxLength === "number" ? params.customParams.maxLength : undefined,
                    thinking:
                        typeof params.customParams?.thinking === "boolean" ? params.customParams.thinking : undefined,
                });
            } else if (workflowFromChannelList && (profile.category === "faceRefine" || profile.category === "depthVideo")) {
                boundWorkflow = applyVideoBindings(workflowItem.json as ComfyuiWorkflowJson, {
                    prompt: params.prompt,
                    assetIds,
                    videoAssetIds,
                    audioAssetIds,
                    firstFrameAssetId,
                    lastFrameAssetId,
                    videoMode: "omni",
                    seed,
                    width,
                    height,
                    duration: params.duration,
                });
            } else {
                boundWorkflow = dispatchComfyuiModelWorkflow(profile, workflowItem.json as Record<string, unknown>, {
                    prompt: params.prompt,
                    width,
                    height,
                    seed,
                    count: params.count,
                    duration: params.duration,
                    step: typeof params.customParams?.steps === "number" ? params.customParams.steps : profile.steps,
                    assetIds,
                    videoAssetIds,
                    audioAssetIds,
                    maskAssetId,
                    firstFrameAssetId,
                    lastFrameAssetId,
                });
            }

            // 6. 提交至 ComfyUI /prompt
            if (options?.signal?.aborted) {
                throw new TaskExecutionError("任务已被中断取消", "cancelled");
            }

            const jobId = await submitJob(boundWorkflow as ComfyuiWorkflowJson, baseUrl, token);

            const initialSnapshot: TaskSnapshot = {
                jobId,
                remoteJobId: jobId,
                phase: "pending",
                queuePosition: 1,
            };

            options?.onProgress?.(initialSnapshot);

            return {
                jobId,
                initialSnapshot,
            };
        } catch (err) {
            throw mapComfyErrorToTaskError(err, "");
        }
    }

    async queryStatus(
        jobId: string,
        channel: ModelChannel,
        options?: TaskQueryOptions,
    ): Promise<TaskSnapshot> {
        const { baseUrl, token } = resolveComfyuiChannelEndpoint(channel);

        try {
            const result = await queryComfyuiJobStatus(jobId, baseUrl, token, options);
            let phase: TaskPhase;
            let artifacts: TaskArtifact[] | undefined;
            let error: string | undefined;

            switch (result.status) {
                case "pending":
                    phase = "pending";
                    break;
                case "running":
                    phase = "running";
                    break;
                case "success":
                    phase = "success";
                    artifacts = mapComfyOutputsToArtifacts(result.outputs, baseUrl);
                    break;
                case "cancelled":
                    phase = "cancelled";
                    break;
                case "error":
                    phase = "error";
                    error = result.error;
                    break;
                case "lost":
                case "not_found":
                default:
                    phase = "lost";
                    break;
            }

            return {
                jobId,
                remoteJobId: jobId,
                phase,
                queuePosition: result.queuePosition,
                error,
                artifacts,
                raw: result,
            };
        } catch (err) {
            throw mapComfyErrorToTaskError(err, jobId);
        }
    }

    async poll(
        jobId: string,
        channel: ModelChannel,
        options?: TaskPollOptions,
    ): Promise<TaskSnapshot> {
        const { baseUrl, token } = resolveComfyuiChannelEndpoint(channel);

        const onProgressBridge = (status: string, detail?: Record<string, unknown>) => {
            if (!options?.onProgress) return;

            if (status === "network_retry") {
                const retryInfo: TaskNetworkRetryInfo = {
                    count: typeof detail?.retryCount === "number" ? detail.retryCount : 1,
                    maxRetries: typeof detail?.maxRetries === "number" ? detail.maxRetries : 5,
                    baseUrl: typeof detail?.baseUrl === "string" ? detail.baseUrl : baseUrl,
                    message: typeof detail?.message === "string" ? detail.message : undefined,
                };
                options.onProgress({
                    jobId,
                    remoteJobId: jobId,
                    phase: "running",
                    networkRetry: retryInfo,
                    raw: detail,
                });
                return;
            }

            if (status === "pending") {
                const queuePosition = typeof detail?.queuePosition === "number" ? detail.queuePosition : undefined;
                options.onProgress({
                    jobId,
                    remoteJobId: jobId,
                    phase: "pending",
                    queuePosition,
                    raw: detail,
                });
                return;
            }

            if (status === "running") {
                const runningSnapshot: TaskSnapshot = { jobId, remoteJobId: jobId, phase: "running", raw: detail };
                if (typeof detail?.progressPct === "number") {
                    runningSnapshot.progressPct = detail.progressPct;
                }
                const classType =
                    typeof detail?.progressNodeClassType === "string" ? detail.progressNodeClassType : undefined;
                if (classType) {
                    runningSnapshot.progressNode = {
                        classType,
                        ...(typeof detail?.progressNodeStep === "number" ? { step: detail.progressNodeStep } : {}),
                        ...(typeof detail?.progressNodeSteps === "number" ? { steps: detail.progressNodeSteps } : {}),
                    };
                }
                options.onProgress(runningSnapshot);
                return;
            }

            options.onProgress({
                jobId,
                remoteJobId: jobId,
                phase: "running",
                raw: detail,
            });
        };

        try {
            if (options?.signal?.aborted) {
                throw new TaskExecutionError("任务已被中断取消", "cancelled", { jobId });
            }

            const res = await pollJobRaw(
                jobId,
                baseUrl,
                token,
                options?.signal,
                options?.deadlineMs,
                options?.onProgress ? onProgressBridge : undefined,
            );

            if (options?.signal?.aborted) {
                throw new TaskExecutionError("任务已被中断取消", "cancelled", { jobId });
            }

            if (!res) {
                throw new TaskExecutionError("任务轮询未返回结果", "execution_failed", { jobId });
            }

            let artifacts = mapComfyOutputsToArtifacts(res.outputs, baseUrl);
            if (!artifacts.some((a) => a.type === "text") && res.job) {
                const fallbackText = extractTextFromJobResponse(res.job);
                if (fallbackText) {
                    artifacts = [{ type: "text", text: fallbackText }, ...artifacts];
                } else {
                    const txtOut = res.outputs?.find(
                        (o) =>
                            o.type === "text" ||
                            o.filename?.endsWith(".txt") ||
                            o.filename?.endsWith(".md") ||
                            o.filename?.endsWith(".json"),
                    );
                    if (txtOut) {
                        const target = txtOut.url || txtOut.id || txtOut.filename;
                        if (target) {
                            try {
                                const rawTxt = await downloadComfyuiText(target, baseUrl, token);
                                const cleaned = cleanExtractedText(rawTxt);
                                if (cleaned) artifacts = [{ type: "text", text: cleaned }];
                            } catch {
                                // ignore text fallback errors for non-text jobs
                            }
                        }
                    }
                }
            }

            return {
                jobId,
                remoteJobId: jobId,
                phase: "success",
                artifacts,
                raw: res.job,
            };
        } catch (err) {
            throw mapComfyErrorToTaskError(err, jobId);
        }
    }

    async cancel(jobId: string, channel: ModelChannel): Promise<void> {
        const { baseUrl, token } = resolveComfyuiChannelEndpoint(channel);
        await cancelJob(jobId, baseUrl, token);
    }
}

export const comfyuiTaskDriver = new ComfyuiTaskDriver();
