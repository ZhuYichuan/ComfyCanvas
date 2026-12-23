import { nanoid } from "nanoid";
import i18n from "@/i18n";
import { CANVAS_NODE_MAX_BOUND, fitNodeSize, isAspectRatioClose } from "@/lib/canvas/canvas-node-size";
import { audioMetadata, imageMetadata, videoMetadata } from "@/lib/canvas/canvas-node-factory";
import { isInterruptedGenerationError } from "@/lib/canvas/canvas-generation-helpers";
import { failCanvasGeneration, settleCanvasGeneration } from "@/lib/canvas/canvas-generation-settlement";
import { getNodeDefinition } from "@/lib/canvas/node-registry";
import type { NodeGenerationContext } from "@/components/canvas/canvas-node-generation";
import type { TaskResourceReference } from "@/services/api/task/types";
import { TaskExecutionError } from "@/services/api/task/errors";
import type { TaskItemRecord } from "@/stores/canvas/use-task-store";
import { resolveMediaUrl, uploadMediaFile, type UploadedFile } from "@/services/file-storage";
import { resolveImageUrl, uploadImage, type UploadedImage } from "@/services/image-storage";
import {
    CanvasNodeType,
    type CanvasNodeData,
    type CanvasNodeImage,
} from "@/types/canvas";

const NODE_STATUS_IDLE = "idle" as const;
const NODE_STATUS_LOADING = "loading" as const;
const NODE_STATUS_SUCCESS = "success" as const;
const NODE_STATUS_ERROR = "error" as const;
const VIDEO_NODE_MAX_WIDTH = 420;
const VIDEO_NODE_MAX_HEIGHT = 420;

export function buildTaskReferencesFromContext(
    context: Pick<NodeGenerationContext, "referenceImages" | "referenceVideos" | "referenceAudios">,
    extraMask?: TaskResourceReference,
): TaskResourceReference[] {
    const refs: TaskResourceReference[] = [];
    for (const img of context.referenceImages || []) {
        refs.push({
            id: img.id,
            type: "image",
            dataUrl: img.dataUrl,
            url: img.url,
            storageKey: img.storageKey,
            name: img.name,
            width: img.width,
            height: img.height,
        });
    }
    for (const vid of context.referenceVideos || []) {
        refs.push({
            id: vid.id,
            type: "video",
            url: vid.url,
            storageKey: vid.storageKey,
            name: vid.name,
            width: vid.width,
            height: vid.height,
            duration: vid.duration,
        });
    }
    for (const aud of context.referenceAudios || []) {
        refs.push({
            id: aud.id,
            type: "audio",
            url: aud.url,
            storageKey: aud.storageKey,
            name: aud.name,
            duration: aud.duration,
        });
    }
    if (extraMask) {
        refs.push(extraMask);
    }
    return refs;
}

export interface ResolvedArtifactMedia {
    image?: UploadedImage;
    media?: UploadedFile;
}

export function doesNodeNeedTaskClaim(node: CanvasNodeData, record: TaskItemRecord): boolean {
    if (
        node.metadata?.status === NODE_STATUS_LOADING ||
        node.metadata?.jobId === record.taskId ||
        Boolean(node.metadata?.images?.some((img) => img.status === NODE_STATUS_LOADING || img.jobId === record.taskId)) ||
        Boolean(node.metadata?.texts?.some((txt) => txt.status === NODE_STATUS_LOADING || txt.jobId === record.taskId))
    ) {
        return true;
    }
    if (
        record.snapshot?.phase === "success" &&
        !node.metadata?.content &&
        !node.metadata?.images?.some((img) => Boolean(img.content)) &&
        !node.metadata?.texts?.some((txt) => Boolean(txt.content))
    ) {
        return true;
    }
    return false;
}

export async function resolveSettledArtifactMedia(
    targetNode: CanvasNodeData,
    record: TaskItemRecord,
): Promise<ResolvedArtifactMedia | undefined> {
    if (record.snapshot?.phase !== "success" || !record.snapshot.artifacts?.length) {
        return undefined;
    }

    const artifacts = record.snapshot.artifacts;
    const primary = artifacts[0];
    const builtinWriteBack = Boolean(getNodeDefinition(targetNode.type)?.useBuiltinPanel?.writeBackToSelf);

    if (targetNode.type === CanvasNodeType.Image || builtinWriteBack || primary.type === "image") {
        const imgArtifact = artifacts.find((a) => a.type === "image") || primary;
        if (imgArtifact.type !== "image") return undefined;
        if (imgArtifact.storageKey) {
            const freshUrl = await resolveImageUrl(imgArtifact.storageKey, imgArtifact.url || "");
            return {
                image: {
                    url: freshUrl,
                    storageKey: imgArtifact.storageKey,
                    width: imgArtifact.width || 0,
                    height: imgArtifact.height || 0,
                    bytes: 0,
                    mimeType: "image/png",
                },
            };
        }
        if (imgArtifact.url) {
            try {
                return { image: await uploadImage(imgArtifact.url) };
            } catch {
                // fallback to raw artifact url inside applySettledTaskToNodes
            }
        }
        return undefined;
    }

    if (primary.type === "video" || primary.type === "audio") {
        if (primary.storageKey) {
            const freshUrl = await resolveMediaUrl(primary.storageKey, primary.url || "");
            return {
                media: {
                    url: freshUrl,
                    storageKey: primary.storageKey,
                    bytes: 0,
                    mimeType: primary.type === "video" ? "video/mp4" : "audio/mpeg",
                },
            };
        }
        if (primary.url) {
            try {
                return { media: await uploadMediaFile(primary.url, primary.type) };
            } catch {
                // fallback
            }
        }
    }

    return undefined;
}

function settleOriginConfigNode(
    nodes: CanvasNodeData[],
    originNodeId: string | undefined,
    statusPatch: { status: "success" | "error" | "idle"; errorDetails?: string },
): CanvasNodeData[] {
    if (!originNodeId) return nodes;
    return nodes.map((n) => {
        if (n.id !== originNodeId || n.type !== CanvasNodeType.Config) return n;
        return {
            ...n,
            metadata: {
                ...n.metadata,
                status: statusPatch.status,
                errorDetails: statusPatch.errorDetails,
                jobId: undefined,
                queuePosition: undefined,
                networkRetryText: undefined,
                progressPct: undefined,
                progressNodeClassType: undefined,
                progressNodeStep: undefined,
                progressNodeSteps: undefined,
                isTimeout: undefined,
            },
        };
    });
}

export function applySettledTaskToNodes(
    prevNodes: CanvasNodeData[],
    record: TaskItemRecord,
    resolved: ResolvedArtifactMedia = {},
): { nodes: CanvasNodeData[]; changed: boolean; toastError?: string } {
    const targetNode = prevNodes.find((n) => n.id === record.nodeId);
    if (!targetNode) return { nodes: prevNodes, changed: false };

    const { snapshot } = record;
    const originNodeId = targetNode.metadata?.generationOriginNodeId;

    if (snapshot.phase === "success") {
        const artifacts = snapshot.artifacts || [];
        if (!artifacts.length) return { nodes: prevNodes, changed: false };

        const primaryArtifact = artifacts[0];
        const builtinWriteBack = Boolean(getNodeDefinition(targetNode.type)?.useBuiltinPanel?.writeBackToSelf);

        if (targetNode.type === CanvasNodeType.Image || builtinWriteBack || primaryArtifact.type === "image") {
            const imgArtifact = artifacts.find((a) => a.type === "image") || primaryArtifact;
            if (imgArtifact.type !== "image" || !imgArtifact.url) {
                return { nodes: prevNodes, changed: false };
            }
            const uploaded: UploadedImage = resolved.image || {
                url: imgArtifact.url,
                storageKey: imgArtifact.storageKey || "",
                width: imgArtifact.width || 0,
                height: imgArtifact.height || 0,
                bytes: 0,
                mimeType: "image/png",
            };

            const hasSlots = Boolean(targetNode.metadata?.images?.length);
            const targetSlotId =
                record.slotId ||
                targetNode.metadata?.images?.find((img) => img.jobId === record.taskId)?.id;

            if (hasSlots) {
                const slotId = targetSlotId || targetNode.metadata!.images![0].id;
                const existingSlot = targetNode.metadata!.images!.find((img) => img.id === slotId);
                const slotSeed =
                    snapshot.raw && typeof (snapshot.raw as { seed?: number }).seed === "number"
                        ? (snapshot.raw as { seed: number }).seed
                        : existingSlot?.seed;
                const item: CanvasNodeImage = {
                    id: slotId,
                    status: NODE_STATUS_SUCCESS,
                    content: uploaded.url,
                    storageKey: uploaded.storageKey,
                    naturalWidth: uploaded.width,
                    naturalHeight: uploaded.height,
                    bytes: uploaded.bytes,
                    mimeType: uploaded.mimeType,
                    seed: slotSeed,
                };

                let nextNodes = prevNodes.map((node) => {
                    if (node.id !== targetNode.id) return node;
                    const images = node.metadata?.images?.map((img) => (img.id === slotId ? item : img)) || [item];
                    const hasActivePrimary = Boolean(
                        node.metadata?.primaryImageId &&
                            images.some((img) => img.id === node.metadata?.primaryImageId && Boolean(img.content)),
                    );
                    if (hasActivePrimary && node.metadata?.content) {
                        return { ...node, metadata: { ...node.metadata, images } };
                    }
                    const shouldLockFrame = Boolean(
                        node.metadata?.freeResize ||
                            isAspectRatioClose(node.width, node.height, uploaded.width, uploaded.height),
                    );
                    const maxEdge = Math.max(node.width, node.height, CANVAS_NODE_MAX_BOUND);
                    const imageSize = shouldLockFrame
                        ? { width: node.width, height: node.height }
                        : fitNodeSize(uploaded.width, uploaded.height, maxEdge, maxEdge);
                    const center = { x: node.position.x + node.width / 2, y: node.position.y + node.height / 2 };
                    const position = shouldLockFrame
                        ? node.position
                        : { x: center.x - imageSize.width / 2, y: center.y - imageSize.height / 2 };
                    return {
                        ...node,
                        position,
                        ...imageSize,
                        metadata: {
                            ...node.metadata,
                            ...imageMetadata(uploaded),
                            images,
                            primaryImageId: slotId,
                            ...(slotSeed !== undefined ? { seed: slotSeed } : {}),
                        },
                    };
                });

                const updatedTarget = nextNodes.find((n) => n.id === targetNode.id);
                const anyLoading = updatedTarget?.metadata?.images?.some((img) => img.status === NODE_STATUS_LOADING);
                if (!anyLoading) {
                    nextNodes = settleCanvasGeneration(nextNodes, { nodeId: targetNode.id, sourceNodeId: originNodeId });
                }
                return { nodes: nextNodes, changed: true };
            }

            // 单图或插件回写节点
            let nextNodes = prevNodes.map((node) => {
                if (node.id !== targetNode.id) return node;
                if (builtinWriteBack) {
                    return {
                        ...node,
                        metadata: {
                            ...node.metadata,
                            ...imageMetadata(uploaded),
                            status: NODE_STATUS_SUCCESS,
                            errorDetails: undefined,
                            jobId: undefined,
                        },
                    };
                }
                const shouldLockFrame = Boolean(
                    node.metadata?.freeResize ||
                        isAspectRatioClose(node.width, node.height, uploaded.width, uploaded.height),
                );
                const maxEdge = Math.max(node.width, node.height, CANVAS_NODE_MAX_BOUND);
                const imageSize = shouldLockFrame
                    ? { width: node.width, height: node.height }
                    : fitNodeSize(uploaded.width, uploaded.height, maxEdge, maxEdge);
                const center = { x: node.position.x + node.width / 2, y: node.position.y + node.height / 2 };
                const position = shouldLockFrame
                    ? node.position
                    : { x: center.x - imageSize.width / 2, y: center.y - imageSize.height / 2 };
                return {
                    ...node,
                    position,
                    ...imageSize,
                    metadata: {
                        ...node.metadata,
                        ...imageMetadata(uploaded),
                        status: NODE_STATUS_SUCCESS,
                        errorDetails: undefined,
                        jobId: undefined,
                    },
                };
            });
            nextNodes = settleOriginConfigNode(nextNodes, originNodeId, { status: NODE_STATUS_SUCCESS });
            return { nodes: nextNodes, changed: true };
        }

        if (targetNode.type === CanvasNodeType.Video || primaryArtifact.type === "video") {
            const vidArtifact = artifacts.find((a) => a.type === "video") || primaryArtifact;
            if (vidArtifact.type !== "video" || !vidArtifact.url) {
                return { nodes: prevNodes, changed: false };
            }
            const video: UploadedFile = resolved.media || {
                url: vidArtifact.url,
                storageKey: vidArtifact.storageKey || "",
                bytes: 0,
                mimeType: "video/mp4",
            };

            let nextNodes = prevNodes.map((node) => {
                if (node.id !== targetNode.id) return node;
                const shouldLockVideoFrame = Boolean(
                    node.metadata?.freeResize ||
                        isAspectRatioClose(
                            node.width,
                            node.height,
                            video.width || node.width,
                            video.height || node.height,
                        ),
                );
                const edge = Math.max(node.width, node.height, CANVAS_NODE_MAX_BOUND, VIDEO_NODE_MAX_WIDTH);
                const videoSize = shouldLockVideoFrame
                    ? { width: node.width, height: node.height }
                    : fitNodeSize(
                          video.width || node.width,
                          video.height || node.height,
                          Math.min(edge, VIDEO_NODE_MAX_WIDTH),
                          Math.min(edge, VIDEO_NODE_MAX_HEIGHT),
                      );
                return {
                    ...node,
                    width: videoSize.width,
                    height: videoSize.height,
                    position: shouldLockVideoFrame
                        ? node.position
                        : {
                              x: node.position.x + node.width / 2 - videoSize.width / 2,
                              y: node.position.y + node.height / 2 - videoSize.height / 2,
                          },
                    metadata: {
                        ...node.metadata,
                        ...videoMetadata(video),
                        status: NODE_STATUS_SUCCESS,
                        errorDetails: undefined,
                        jobId: undefined,
                        isTimeout: undefined,
                    },
                };
            });
            nextNodes = settleOriginConfigNode(nextNodes, originNodeId, { status: NODE_STATUS_SUCCESS });
            return { nodes: nextNodes, changed: true };
        }

        if (targetNode.type === CanvasNodeType.Audio || primaryArtifact.type === "audio") {
            const audArtifact = artifacts.find((a) => a.type === "audio") || primaryArtifact;
            if (audArtifact.type !== "audio" || !audArtifact.url) {
                return { nodes: prevNodes, changed: false };
            }
            const audio: UploadedFile = resolved.media || {
                url: audArtifact.url,
                storageKey: audArtifact.storageKey || "",
                bytes: 0,
                mimeType: "audio/mpeg",
            };
            let nextNodes = prevNodes.map((node) =>
                node.id === targetNode.id
                    ? {
                          ...node,
                          metadata: {
                              ...node.metadata,
                              ...audioMetadata(audio),
                              status: NODE_STATUS_SUCCESS,
                              errorDetails: undefined,
                              jobId: undefined,
                              isTimeout: undefined,
                          },
                      }
                    : node,
            );
            nextNodes = settleOriginConfigNode(nextNodes, originNodeId, { status: NODE_STATUS_SUCCESS });
            return { nodes: nextNodes, changed: true };
        }

        if (targetNode.type === CanvasNodeType.Text || primaryArtifact.type === "text") {
            const txtArtifact = artifacts.find((a) => a.type === "text") || primaryArtifact;
            if (txtArtifact.type !== "text") {
                return { nodes: prevNodes, changed: false };
            }
            const content = txtArtifact.text;
            const slotId =
                record.slotId ||
                targetNode.metadata?.texts?.find((t) => t.jobId === record.taskId)?.id ||
                targetNode.metadata?.texts?.[0]?.id;

            let nextNodes = prevNodes.map((node) => {
                if (node.id !== targetNode.id) return node;
                const texts = node.metadata?.texts?.map((item) =>
                    item.id === slotId
                        ? { ...item, content, status: NODE_STATUS_SUCCESS, errorDetails: undefined, jobId: undefined, isTimeout: undefined }
                        : item,
                );
                const isPrimary = !slotId || !node.metadata?.primaryTextId || node.metadata.primaryTextId === slotId || !node.metadata.content;
                return {
                    ...node,
                    metadata: {
                        ...node.metadata,
                        ...(isPrimary ? { content } : {}),
                        ...(texts ? { texts } : {}),
                        ...(!texts?.length ? { status: NODE_STATUS_SUCCESS, errorDetails: undefined, jobId: undefined, isTimeout: undefined } : {}),
                    },
                };
            });

            const updatedTarget = nextNodes.find((n) => n.id === targetNode.id);
            const anyLoading = updatedTarget?.metadata?.texts?.some((t) => t.status === NODE_STATUS_LOADING);
            if (!anyLoading) {
                nextNodes = settleCanvasGeneration(nextNodes, { nodeId: targetNode.id, sourceNodeId: originNodeId });
            }
            return { nodes: nextNodes, changed: true };
        }

        return { nodes: prevNodes, changed: false };
    }

    if (snapshot.phase === "error" || snapshot.phase === "lost") {
        const errorMessage = snapshot.error || i18n.t("canvas.projectPage.generationFailed");
        const hasRemote = Boolean(record.remoteJobId || snapshot.remoteJobId);
        const isNetworkInterruption =
            Boolean(snapshot.networkRetry) ||
            isInterruptedGenerationError(errorMessage) ||
            errorMessage.includes("无法连接");
        const category = snapshot.phase === "lost" ? "lost" : isNetworkInterruption ? "network" : "execution_failed";
        const err = new TaskExecutionError(errorMessage, category, {
            jobId: hasRemote ? record.taskId : undefined,
        });

        let nextNodes = failCanvasGeneration(prevNodes, {
            nodeId: targetNode.id,
            sourceNodeId: originNodeId,
            slotId: record.slotId,
            error: err,
        });

        // 若任务尚未拿到远端 remoteJobId，明确剥离残余 jobId
        if (!hasRemote) {
            nextNodes = nextNodes.map((n) => {
                if (n.id !== targetNode.id) return n;
                return {
                    ...n,
                    metadata: {
                        ...n.metadata,
                        jobId: n.metadata?.status === NODE_STATUS_ERROR ? undefined : n.metadata?.jobId,
                        images: n.metadata?.images?.map((img) =>
                            (!record.slotId || img.id === record.slotId) && img.status === NODE_STATUS_ERROR
                                ? { ...img, jobId: undefined }
                                : img,
                        ),
                        texts: n.metadata?.texts?.map((txt) =>
                            (!record.slotId || txt.id === record.slotId) && txt.status === NODE_STATUS_ERROR
                                ? { ...txt, jobId: undefined }
                                : txt,
                        ),
                    },
                };
            });
        }

        return { nodes: nextNodes, changed: true, toastError: errorMessage };
    }

    if (snapshot.phase === "cancelled") {
        let nextNodes = prevNodes.map((node) => {
            if (node.id !== targetNode.id) return node;
            const images = node.metadata?.images?.map((img) =>
                (!record.slotId || img.id === record.slotId || img.jobId === record.taskId) && img.status === NODE_STATUS_LOADING
                    ? { ...img, status: img.content ? NODE_STATUS_SUCCESS : NODE_STATUS_IDLE, errorDetails: undefined, jobId: undefined, isTimeout: undefined }
                    : img,
            );
            const texts = node.metadata?.texts?.map((txt) =>
                (!record.slotId || txt.id === record.slotId || txt.jobId === record.taskId) && txt.status === NODE_STATUS_LOADING
                    ? { ...txt, status: txt.content ? NODE_STATUS_SUCCESS : NODE_STATUS_IDLE, errorDetails: undefined, jobId: undefined, isTimeout: undefined }
                    : txt,
            );
            const completedImages = images?.filter((img) => Boolean(img.content)) || [];
            const completedTexts = texts?.filter((txt) => Boolean(txt.content)) || [];
            const stillLoading =
                Boolean(images?.some((img) => img.status === NODE_STATUS_LOADING)) ||
                Boolean(texts?.some((txt) => txt.status === NODE_STATUS_LOADING));
            const hasSuccess = completedImages.length > 0 || completedTexts.length > 0 || Boolean(node.metadata?.content);
            return {
                ...node,
                metadata: {
                    ...node.metadata,
                    status: stillLoading ? NODE_STATUS_LOADING : hasSuccess ? NODE_STATUS_SUCCESS : NODE_STATUS_IDLE,
                    errorDetails: undefined,
                    jobId: undefined,
                    isTimeout: undefined,
                    ...(images ? { images } : {}),
                    ...(texts ? { texts } : {}),
                },
            };
        });
        const updatedTarget = nextNodes.find((n) => n.id === targetNode.id);
        if (updatedTarget?.metadata?.status !== NODE_STATUS_LOADING) {
            nextNodes = settleOriginConfigNode(nextNodes, originNodeId, { status: NODE_STATUS_IDLE });
        }
        return { nodes: nextNodes, changed: true };
    }

    return { nodes: prevNodes, changed: false };
}

export function ensureSlotId(existing?: string): string {
    return existing || nanoid();
}
