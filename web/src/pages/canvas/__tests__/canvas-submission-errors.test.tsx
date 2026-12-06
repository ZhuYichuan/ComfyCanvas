import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import CanvasPage from "../project";
import { ComfyuiApiError, ComfyuiNetworkError } from "@/services/api/comfyui";
import { registerTaskDriver, resetTaskDrivers } from "@/services/api/task/registry";
import type { TaskLifecycleDriver, TaskSnapshot } from "@/services/api/task/types";
import { defaultConfig, type ModelChannel } from "@/stores/use-config-store";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData } from "@/types/canvas";
import type { CanvasProject } from "@/stores/canvas/use-canvas-store";
import { isUnsettledPhase, useTaskStore } from "@/stores/canvas/use-task-store";

const harness = vi.hoisted(() => ({
    project: null as unknown as CanvasProject,
    config: null as unknown as typeof defaultConfig,
    generateRef: null as unknown as { current: (id: string, mode: string, prompt: string, intent?: "repeat") => Promise<void> },
    faceRefineProps: null as unknown as import("@/components/canvas/canvas-face-refine-modal").CanvasFaceRefineModalProps,
    depthVideoProps: null as unknown as import("@/components/canvas/canvas-depth-video-modal").CanvasDepthVideoModalProps,
    toolbarProps: null as unknown as { onFaceRefine: (node: CanvasNodeData) => void; onDepthVideo: (node: CanvasNodeData) => void },
    inspectorProps: null as unknown as { canvasSize: { width: number; height: number }; viewport: { x: number; y: number; k: number } },
    canvasRef: null as unknown as React.RefObject<HTMLDivElement | null>,
    canvasRect: { width: 900, height: 760 },
    resizeObservers: [] as { callback: ResizeObserverCallback; observe: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }[],
    nodesRef: null as unknown as { current: CanvasNodeData[] },
    connectionsRef: null as unknown as { current: CanvasConnection[] },
    setNodes: null as unknown as React.Dispatch<React.SetStateAction<CanvasNodeData[]>>,
    setConnections: null as unknown as React.Dispatch<React.SetStateAction<CanvasConnection[]>>,
    nodeProps: new Map<string, { data: CanvasNodeData; onRetry: (node: CanvasNodeData) => void; onRetryBatchImage: (node: CanvasNodeData, imageId: string) => void }>(),
    requestImage: vi.fn(), requestText: vi.fn(), requestVideo: vi.fn(), requestAudio: vi.fn(),
    uploadImage: vi.fn(), storeVideo: vi.fn(), readImage: vi.fn(), storedImages: new Map<string, string>(),
    message: { error: vi.fn(), warning: vi.fn(), success: vi.fn(), info: vi.fn(), loading: vi.fn() },
    noop: () => {},
    t: (key: string) => key,
}));

vi.mock("localforage", () => ({ default: { createInstance: () => ({ getItem: async () => null, setItem: async () => undefined }) } }));
vi.mock("react-router-dom", () => ({ useParams: () => ({ id: "test-project" }), useNavigate: () => harness.noop, useSearchParams: () => [new URLSearchParams(), harness.noop] }));
vi.mock("react-i18next", async (original) => ({ ...await original<typeof import("react-i18next")>(), useTranslation: () => ({ t: harness.t }) }));
vi.mock("antd", () => ({ App: { useApp: () => ({ message: harness.message, modal: {} }) }, Button: () => null, Modal: () => null }));
vi.mock("@/stores/use-config-store", async (original) => {
    const useConfigStore = Object.assign(
        (selector: (state: unknown) => unknown) => selector({ config: harness.config, isAiConfigReady: () => true, openConfigDialog: harness.noop }),
        { getState: () => ({ config: harness.config, isAiConfigReady: () => true, openConfigDialog: harness.noop }) },
    );
    return {
        ...await original<typeof import("@/stores/use-config-store")>(),
        useConfigStore,
        useEffectiveConfig: () => harness.config,
    };
});
vi.mock("@/stores/canvas/use-canvas-store", () => {
    const openProject = () => harness.project;
    return { useCanvasStore: (selector: (state: unknown) => unknown) => selector({ hydrated: true, projects: [harness.project], openProject, updateProject: harness.noop }) };
});
vi.mock("@/stores/use-agent-store", () => ({ useAgentStore: (selector: (state: unknown) => unknown) => selector({}) }));
vi.mock("@/stores/use-asset-store", () => ({ useAssetStore: (selector: (state: unknown) => unknown) => selector({ addAsset: harness.noop, cleanupImages: harness.noop }) }));
vi.mock("@/stores/use-theme-store", () => ({ useThemeStore: (selector: (state: unknown) => unknown) => selector({ theme: "light" }) }));
vi.mock("@/stores/use-collab-store", () => ({ useCollabStore: (selector: (state: unknown) => unknown) => selector({}) }));
vi.mock("@/pages/canvas/hooks/use-canvas-collab", () => ({ useCanvasCollab: () => ({ broadcastCanvasSync: harness.noop, broadcastNodesPatch: harness.noop, broadcastGenerationStatus: harness.noop, broadcastCursor: harness.noop }) }));
vi.mock("@/pages/canvas/hooks/use-agent-bridge", () => ({ useAgentBridge: ({ generateNodeRef, nodesRef, connectionsRef, setNodes, setConnections }: { generateNodeRef: typeof harness.generateRef; nodesRef: typeof harness.nodesRef; connectionsRef: typeof harness.connectionsRef; setNodes: typeof harness.setNodes; setConnections: typeof harness.setConnections }) => { harness.generateRef = generateNodeRef; harness.nodesRef = nodesRef; harness.connectionsRef = connectionsRef; harness.setNodes = setNodes; harness.setConnections = setConnections; return { applyAgentOps: harness.noop }; } }));
vi.mock("@/pages/canvas/hooks/use-plugin-host", () => ({ usePluginHost: () => ({ pluginHost: {}, renderPluginPanel: harness.noop, buildNodeToolbarItems: harness.noop }) }));
vi.mock("@/services/api/image", () => ({ requestGeneration: harness.requestImage, requestEdit: harness.requestImage, requestImageQuestion: harness.requestText }));
vi.mock("@/services/api/video", () => ({ requestVideoGeneration: harness.requestVideo, storeGeneratedVideo: harness.storeVideo }));
vi.mock("@/services/api/audio", () => ({ requestAudioGeneration: harness.requestAudio, storeGeneratedAudio: vi.fn() }));
vi.mock("@/services/file-storage", async (original) => {
    const actual = await original<typeof import("@/services/file-storage")>();
    return {
        ...actual,
        uploadMediaFile: async (url: string, kind: "video" | "audio") => {
            if (kind === "video") {
                const stored = await harness.storeVideo({ url });
                return {
                    url: stored?.url || url,
                    storageKey: stored?.storageKey || "video:stored",
                    width: stored?.width || 640,
                    height: stored?.height || 360,
                    bytes: stored?.bytes || 1,
                    mimeType: stored?.mimeType || "video/mp4",
                };
            }
            const { storeGeneratedAudio } = await import("@/services/api/audio");
            const stored = await storeGeneratedAudio(new Blob(["audio"]));
            return {
                url: stored?.url || url,
                storageKey: stored?.storageKey || "audio:stored",
                bytes: stored?.bytes || 1,
                mimeType: stored?.mimeType || "audio/mpeg",
            };
        },
    };
});
vi.mock("@/services/image-storage", async (original) => {
    const actual = await original<typeof import("@/services/image-storage")>();
    return {
        ...actual,
        uploadImage: harness.uploadImage,
        imageToDataUrl: async (image: Parameters<typeof actual.imageToDataUrl>[0]) => {
            harness.readImage(image);
            return image.storageKey && harness.storedImages.has(image.storageKey) ? harness.storedImages.get(image.storageKey) : actual.imageToDataUrl(image);
        },
    };
});
vi.mock("@/components/canvas/nodes/builtin-nodes", () => ({ registerBuiltinNodes: harness.noop }));
vi.mock("@/components/canvas/infinite-canvas", () => ({ InfiniteCanvas: ({ children, containerRef }: { children: React.ReactNode; containerRef: React.RefObject<HTMLDivElement | null> }) => { harness.canvasRef = containerRef; return React.createElement("div", { ref: containerRef, "data-testid": "canvas-surface" }, children); } }));
vi.mock("@/components/canvas/canvas-node", () => ({ CanvasNode: (props: typeof harness.nodeProps extends Map<string, infer Props> ? Props : never) => { harness.nodeProps.set(props.data.id, props); return null; } }));
vi.mock("@/components/canvas/canvas-config-composer", () => ({ CanvasConfigComposer: () => null }));
vi.mock("@/components/canvas/canvas-config-node-panel", () => ({ CanvasConfigNodePanel: () => null }));
vi.mock("@/components/canvas/canvas-connections", () => ({ ActiveConnectionPath: () => null, ConnectionPath: () => null }));
vi.mock("@/components/canvas/canvas-context-menu", () => ({ CanvasNodeContextMenu: () => null }));
vi.mock("@/components/canvas/canvas-node-crop-dialog", () => ({ CanvasNodeCropDialog: () => null }));
vi.mock("@/components/canvas/canvas-node-mask-edit-dialog", () => ({ CanvasNodeMaskEditDialog: () => null }));
vi.mock("@/components/canvas/canvas-node-split-dialog", () => ({ CanvasNodeSplitDialog: () => null }));
vi.mock("@/components/canvas/canvas-node-upscale-dialog", () => ({ CanvasNodeUpscaleDialog: () => null }));
vi.mock("@/components/canvas/canvas-face-refine-modal", () => ({ CanvasFaceRefineModal: (props: typeof harness.faceRefineProps) => { harness.faceRefineProps = props; return null; } }));
vi.mock("@/components/canvas/canvas-depth-video-modal", () => ({ CanvasDepthVideoModal: (props: typeof harness.depthVideoProps) => { harness.depthVideoProps = props; return null; } }));
vi.mock("@/components/canvas/canvas-node-hover-toolbar", () => ({ CanvasNodeHoverToolbar: (props: typeof harness.toolbarProps) => { harness.toolbarProps = props; return null; }, CanvasNodeInfoModal: () => null }));
vi.mock("@/components/canvas/canvas-node-inspector-overlay", () => ({ CanvasNodeInspectorOverlay: (props: typeof harness.inspectorProps) => { harness.inspectorProps = props; return null; } }));
vi.mock("@/components/canvas/canvas-mini-map", () => ({ Minimap: () => null }));
vi.mock("@/components/canvas/canvas-alignment-guides", () => ({ CanvasAlignmentGuides: () => null }));
vi.mock("@/components/canvas/canvas-multi-selection-overlay", () => ({ CanvasMultiSelectionOverlay: () => null }));
vi.mock("@/components/canvas/canvas-node-prompt-panel", () => ({ CanvasNodePromptPanel: () => null }));
vi.mock("@/components/canvas/canvas-toolbar", () => ({ CanvasToolbar: () => null }));
vi.mock("@/components/canvas/asset-picker-modal", () => ({ AssetPickerModal: () => null }));
vi.mock("@/components/canvas/canvas-side-panel", () => ({ CanvasSidePanel: () => null }));
vi.mock("@/components/canvas/canvas-zoom-controls", () => ({ CanvasZoomControls: () => null }));
vi.mock("@/components/canvas/canvas-collab-cursors", () => ({ CanvasCollabCursors: () => null, CanvasCollabSelectionOutlines: () => null }));
vi.mock("@/components/canvas/canvas-collab-modal", () => ({ CanvasCollabModal: () => null }));
vi.mock("@/components/canvas/canvas-plugin-manager-modal", () => ({ CanvasPluginManagerModal: () => null }));
vi.mock("@/components/canvas/canvas-refresh-shell", () => ({ CanvasRefreshShell: () => null }));
vi.mock("@/components/canvas/canvas-top-bar", () => ({ CanvasTopBar: () => null }));
vi.mock("@/components/canvas/canvas-create-menus", () => ({ ConnectionCreateMenu: () => null, NodeCreateMenu: () => null }));

let root: Root;
const nodeTypes = { image: CanvasNodeType.Image, audio: CanvasNodeType.Audio, video: CanvasNodeType.Video, text: CanvasNodeType.Text };

let driverSeq = 0;
let activeRemoteCount = 0;
let maxConcurrentObserved = 0;
let canceledRemoteIds: string[] = [];
const pendingDriverExecutions = new Map<string, Promise<TaskSnapshot>>();

async function flushTasks(maxTicks = 40) {
    await act(async () => {
        for (let i = 0; i < maxTicks; i++) {
            await Promise.resolve();
            await new Promise<void>((r) => setTimeout(r, 0));
            const records = Object.values(useTaskStore.getState().taskRecords);
            const hasUnsettled = records.some((r) => isUnsettledPhase(r.snapshot.phase));
            if (!hasUnsettled && pendingDriverExecutions.size === 0) {
                await Promise.resolve();
                await new Promise<void>((r) => setTimeout(r, 0));
                break;
            }
        }
    });
}

function createFakeTaskDriver(): TaskLifecycleDriver {
    const buildProgressBridge = (
        onRemoteProgress: ((snapshot: TaskSnapshot) => void) | undefined,
        onDispatched: (jobId?: string) => void,
        getRemoteId: () => string,
        setRemoteId: (id: string) => void,
        onLatestSnap?: (snap: TaskSnapshot) => void,
    ) => {
        return (status: string, detail?: any) => {
            if (detail?.jobId && typeof detail.jobId === "string") {
                setRemoteId(detail.jobId);
            }
            const rid = getRemoteId();
            const snap: TaskSnapshot = {
                jobId: rid || "pending-remote",
                remoteJobId: detail?.jobId || rid || undefined,
                phase: status === "pending" ? "pending" : "running",
                progressPct: detail?.progressPct,
                progressNode: detail?.progressNodeClassType
                    ? {
                          classType: detail.progressNodeClassType,
                          step: detail.progressNodeStep,
                          steps: detail.progressNodeSteps,
                      }
                    : undefined,
                queuePosition: detail?.queuePosition,
            };
            onLatestSnap?.(snap);
            onRemoteProgress?.(snap);
            if (status === "submitted" || status === "running" || status === "pending") {
                onDispatched(detail?.jobId);
            }
        };
    };

    return {
        checkHealth: async () => true,
        submitTask: async (profile, params, channel, options) => {
            let remoteId = "";
            let latestSnap: TaskSnapshot | undefined;
            let resolved = false;
            let notifyDispatched: (id?: string) => void = () => {};
            const dispatchedPromise = new Promise<string | undefined>((resolve) => {
                notifyDispatched = (id?: string) => {
                    if (!resolved) {
                        resolved = true;
                        resolve(id);
                    }
                };
            });

            const legacyConfig = {
                ...harness.config,
                channelId: channel.id,
                ...(params.customParams?.workflowId ? { workflowId: String(params.customParams.workflowId) } : {}),
                ...(params.customParams?.videoMode ? { videoMode: params.customParams.videoMode } : {}),
            };
            const onProgress = buildProgressBridge(
                options?.onProgress,
                notifyDispatched,
                () => remoteId,
                (id) => {
                    remoteId = id;
                },
                (snap) => {
                    latestSnap = snap;
                },
            );

            const runExec = async (): Promise<TaskSnapshot> => {
                activeRemoteCount += 1;
                maxConcurrentObserved = Math.max(maxConcurrentObserved, activeRemoteCount);
                try {
                    if (profile.capability === "text") {
                        const text = await harness.requestText(
                            legacyConfig,
                            [{ role: "user", content: params.prompt }],
                            () => undefined,
                            {
                                signal: options?.signal,
                                seed: params.seed,
                                maxLength: params.customParams?.maxLength,
                                thinking: params.customParams?.thinking,
                                onProgress,
                            },
                        );
                        const fid = remoteId || "remote-text";
                        return { jobId: fid, remoteJobId: fid, phase: "success", artifacts: [{ type: "text", text: text || "生成文本" }] };
                    }
                    if (profile.capability === "video") {
                        const refs = params.references || [];
                        const { imageToDataUrl } = await import("@/services/image-storage");
                        const images = await Promise.all(
                            refs
                                .filter((r) => r.type === "image")
                                .map(async (r) => {
                                    if (!r.dataUrl && r.storageKey) {
                                        const dataUrl = await imageToDataUrl({ storageKey: r.storageKey } as any);
                                        return { ...r, dataUrl: dataUrl || r.dataUrl };
                                    }
                                    return r;
                                }),
                        );
                        const referenceVideos = refs.filter((r) => r.type === "video");
                        const referenceAudios = refs.filter((r) => r.type === "audio");
                        const isTool = profile.category === "faceRefine" || profile.category === "depthVideo";
                        const rawRes = await harness.requestVideo(legacyConfig, params.prompt, images, {
                            signal: options?.signal,
                            channelId: channel.id,
                            workflowId: legacyConfig.workflowId,
                            videoMode: legacyConfig.videoMode === "frame" ? "frame" : "omni",
                            model: isTool ? undefined : profile.id,
                            firstFrame: undefined,
                            lastFrame: undefined,
                            referenceVideos,
                            referenceAudios,
                            onProgress,
                        });
                        const stored = await harness.storeVideo(rawRes);
                        const fid = remoteId || "remote-video";
                        const url = stored?.url || rawRes?.url || "http://127.0.0.1:8188/view?filename=refined.mp4";
                        return {
                            jobId: fid,
                            remoteJobId: fid,
                            phase: "success",
                            artifacts: [{ type: "video", url, width: stored?.width || 640, height: stored?.height || 360 }],
                        };
                    }
                    if (profile.capability === "audio") {
                        const rawRes = await harness.requestAudio(legacyConfig, params.prompt, {
                            signal: options?.signal,
                            onProgress,
                            duration: params.duration,
                            seed: params.seed,
                            model: profile.id,
                            channelId: channel.id,
                            workflowId: legacyConfig.workflowId,
                        });
                        const { storeGeneratedAudio } = await import("@/services/api/audio");
                        const stored = await storeGeneratedAudio(rawRes?.blob || new Blob(["audio"]));
                        const fid = rawRes?.jobId || remoteId || "remote-audio";
                        return {
                            jobId: fid,
                            remoteJobId: fid,
                            phase: "success",
                            artifacts: [{ type: "audio", url: stored?.url || "http://127.0.0.1:8188/view?filename=test.mp3", storageKey: stored?.storageKey }],
                        };
                    }
                    const results = await harness.requestImage(legacyConfig, params.prompt, {
                        signal: options?.signal,
                        onProgress,
                    });
                    const fid = remoteId || "remote-image";
                    return {
                        jobId: fid,
                        remoteJobId: fid,
                        phase: "success",
                        artifacts: (results || [{ dataUrl: "data:image/png;base64,AA==" }]).map((it: any) => ({
                            type: "image" as const,
                            url: it.dataUrl || "data:image/png;base64,AA==",
                        })),
                    };
                } finally {
                    activeRemoteCount = Math.max(0, activeRemoteCount - 1);
                }
            };

            const execPromise = runExec();
            execPromise.catch(() => undefined);

            const winner = await Promise.race([
                execPromise.then((snap) => ({ kind: "settled" as const, snap })),
                dispatchedPromise.then((id) => ({ kind: "dispatched" as const, id })),
            ]);

            if (winner.kind === "settled") {
                const finalRemoteId = remoteId || winner.snap.remoteJobId || `remote-${++driverSeq}`;
                pendingDriverExecutions.set(
                    finalRemoteId,
                    Promise.resolve({ ...winner.snap, jobId: finalRemoteId, remoteJobId: finalRemoteId }),
                );
                return { jobId: finalRemoteId };
            }

            const finalRemoteId = winner.id || remoteId || `remote-${++driverSeq}`;
            remoteId = finalRemoteId;
            pendingDriverExecutions.set(
                finalRemoteId,
                execPromise.then((snap) => ({ ...snap, jobId: finalRemoteId, remoteJobId: finalRemoteId })),
            );
            return {
                jobId: finalRemoteId,
                initialSnapshot: latestSnap
                    ? { ...latestSnap, jobId: finalRemoteId, remoteJobId: finalRemoteId }
                    : undefined,
            };
        },
        queryStatus: async (jobId) => ({
            jobId,
            remoteJobId: jobId,
            phase: "running",
        }),
        poll: async (jobId, channel, options) => {
            const pending = pendingDriverExecutions.get(jobId);
            if (pending) {
                try {
                    return await pending;
                } finally {
                    pendingDriverExecutions.delete(jobId);
                }
            }
            // Resume path for pre-existing accepted jobs
            const node = harness.nodesRef.current.find(
                (n) =>
                    n.metadata?.jobId === jobId ||
                    n.metadata?.images?.some((img) => img.jobId === jobId) ||
                    n.metadata?.texts?.some((txt) => txt.jobId === jobId),
            ) || harness.nodesRef.current[0];
            const bridge = (status: string, detail?: any) => {
                options?.onProgress?.({
                    jobId,
                    remoteJobId: jobId,
                    phase: status === "pending" ? "pending" : "running",
                    progressPct: detail?.progressPct,
                });
            };
            const legacyConfig = { ...harness.config, channelId: channel.id };
            if (node?.type === CanvasNodeType.Audio || jobId.includes("audio")) {
                const rawRes = await harness.requestAudio(legacyConfig, node?.metadata?.prompt || "", {
                    jobId,
                    signal: options?.signal,
                    onProgress: bridge,
                });
                const { storeGeneratedAudio } = await import("@/services/api/audio");
                const stored = await storeGeneratedAudio(rawRes?.blob || new Blob(["audio"]));
                return {
                    jobId,
                    remoteJobId: jobId,
                    phase: "success",
                    artifacts: [{ type: "audio", url: stored?.url || "http://127.0.0.1:8188/view?filename=resumed.mp3", storageKey: stored?.storageKey }],
                };
            }
            if (node?.type === CanvasNodeType.Video || jobId.includes("face") || jobId.includes("depth")) {
                const rawRes = await harness.requestVideo(legacyConfig, node?.metadata?.prompt || "", [], {
                    jobId,
                    referenceVideos: [],
                    referenceAudios: [],
                    signal: options?.signal,
                    onProgress: bridge,
                });
                const stored = await harness.storeVideo(rawRes);
                return {
                    jobId,
                    remoteJobId: jobId,
                    phase: "success",
                    artifacts: [{ type: "video", url: stored?.url || rawRes?.url || "http://127.0.0.1:8188/view?filename=resumed.mp4" }],
                };
            }
            const results = await harness.requestImage(legacyConfig, node?.metadata?.prompt || "", {
                jobId,
                signal: options?.signal,
                onProgress: bridge,
            });
            return {
                jobId,
                remoteJobId: jobId,
                phase: "success",
                artifacts: (results || [{ dataUrl: "data:image/png;base64,AA==" }]).map((it: any) => ({
                    type: "image" as const,
                    url: it.dataUrl || "data:image/png;base64,AA==",
                })),
            };
        },
        cancel: async (jobId) => {
            canceledRemoteIds.push(jobId);
        },
    };
}

function failure(kind: "network" | 401 | 503 = "network") {
    const url = "http://127.0.0.1:8189/prompt";
    const error = kind === "network"
        ? new ComfyuiNetworkError("http://127.0.0.1:8189", undefined, new TypeError("Failed to fetch"), { url, method: "POST" })
        : new ComfyuiApiError("请求失败", kind, { url, method: "POST" });
    error.message = `渠道「第二台 ComfyUI」：${error.message}`;
    return error;
}

function rejectRequests(error: Error) {
    for (const request of [harness.requestImage, harness.requestText, harness.requestVideo, harness.requestAudio]) request.mockRejectedValue(error);
}

function makeNode(type: CanvasNodeData["type"], metadata: CanvasNodeData["metadata"] = {}): CanvasNodeData {
    return { id: "source", type, title: "测试节点", position: { x: 0, y: 0 }, width: 340, height: 240, metadata: { prompt: "测试提示词", count: 1, channelId: "builtin", ...metadata } };
}

async function mount(node: CanvasNodeData, otherNodes: CanvasNodeData[] = []) {
    harness.project.nodes = [node, ...otherNodes];
    await act(async () => root.render(React.createElement(CanvasPage)));
}

beforeEach(() => {
    driverSeq = 0;
    activeRemoteCount = 0;
    maxConcurrentObserved = 0;
    canceledRemoteIds = [];
    pendingDriverExecutions.clear();
    useTaskStore.setState({ activeTasks: {}, nodeTaskMap: {}, nodeTaskIds: {}, taskRecords: {}, hostQueues: {} });
    vi.resetAllMocks();
    registerTaskDriver("comfyui", createFakeTaskDriver());
    vi.stubGlobal("React", React);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    harness.canvasRect = { width: 900, height: 760 };
    harness.resizeObservers = [];
    harness.inspectorProps = null as unknown as typeof harness.inspectorProps;
    vi.stubGlobal("ResizeObserver", class {
        observe = vi.fn();
        disconnect = vi.fn();
        constructor(public callback: ResizeObserverCallback) { harness.resizeObservers.push(this); }
    });
    const elementRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function () {
        return this.dataset.testid === "canvas-surface" ? new DOMRect(0, 0, harness.canvasRect.width, harness.canvasRect.height) : elementRect.call(this);
    });
    harness.nodeProps.clear();
    harness.storedImages.clear();
    harness.config = { ...defaultConfig, count: "1", canvasImageCount: "1" };
    harness.project = { id: "test-project", title: "测试画布", nodes: [], connections: [], chatSessions: [], activeChatId: null, backgroundMode: "lines", showImageInfo: false, viewport: { x: 0, y: 0, k: 1 }, createdAt: "", updatedAt: "" };
    root = createRoot(document.createElement("div"));
    rejectRequests(failure());
    harness.uploadImage.mockImplementation(async (dataUrl: string) => {
        harness.storedImages.set("image:success", dataUrl);
        return { url: dataUrl, storageKey: "image:success", width: 256, height: 256, bytes: 1, mimeType: "image/png" };
    });
});

afterEach(async () => {
    await flushTasks(8);
    await act(async () => root.unmount());
    resetTaskDrivers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe("canvas dimensions after project restoration", () => {
    it("observes the canvas when asynchronous restoration mounts it and gives overlays its real size", async () => {
        await mount(makeNode(CanvasNodeType.Image));
        const canvas = harness.canvasRef.current;
        expect(canvas).not.toBeNull();
        expect(harness.resizeObservers.some((observer) => observer.observe.mock.calls.some(([element]) => element === canvas)), "the canvas does not exist during the first page effect, so observation must start after restoration").toBe(true);
        expect(harness.inspectorProps.canvasSize).toEqual({ width: 900, height: 760 });
    });

    it("updates overlay bounds when the observed canvas changes size", async () => {
        await mount(makeNode(CanvasNodeType.Image));
        const observer = harness.resizeObservers.find((item) => item.observe.mock.calls.some(([element]) => element === harness.canvasRef.current));
        expect(observer, "the mounted canvas must be observed before resize events can update overlay bounds").toBeDefined();
        harness.canvasRect = { width: 640, height: 520 };
        await act(async () => observer!.callback([], observer as unknown as ResizeObserver));
        expect(harness.inspectorProps.canvasSize).toEqual({ width: 640, height: 520 });
    });

    it("preserves the restored viewport while measuring and resizing the canvas", async () => {
        const savedViewport = { x: 123, y: 456, k: 0.4 };
        harness.project.viewport = savedViewport;
        await mount(makeNode(CanvasNodeType.Image));
        expect(harness.inspectorProps.viewport).toEqual(savedViewport);
        const observer = harness.resizeObservers.find((item) => item.observe.mock.calls.some(([element]) => element === harness.canvasRef.current))!;
        harness.canvasRect = { width: 640, height: 520 };
        await act(async () => observer.callback([], observer as unknown as ResizeObserver));
        expect(harness.inspectorProps.viewport).toEqual(savedViewport);
    });
});

describe("canvas submission failure settlement through the page callbacks", () => {
    for (const action of ["repeat", "retry"] as const) it(`${action}: keeps face refinement's original video and selected tool workflow`, async () => {
        configureVideoTools();
        const originalVideo = "http://127.0.0.1:8188/view?filename=original.mp4";
        const referenceImage = "data:image/png;base64,AA==";
        await mount(makeNode(CanvasNodeType.Video, { status: "success", content: originalVideo, references: [referenceImage], generationReferences: [] }));
        harness.requestVideo.mockResolvedValue({});
        harness.storeVideo.mockResolvedValue({ url: "http://127.0.0.1:8188/view?filename=refined.mp4", width: 640, height: 360, bytes: 1, mimeType: "video/mp4" });
        await act(async () => harness.toolbarProps.onFaceRefine(harness.nodeProps.get("source")!.data));
        await act(async () => harness.faceRefineProps.onConfirm({ channelId: "face-host", workflowId: "face-refine-workflow", prompt: "修复面部细节" }));
        await flushTasks();
        const result = [...harness.nodeProps.values()].find(({ data }) => data.id !== "source")!.data;
        expect(result.metadata?.status).toBe("success");
        expect(harness.requestVideo).toHaveBeenCalledTimes(1);
        expect(harness.requestVideo.mock.calls[0][3]).toMatchObject({ channelId: "face-host", workflowId: "face-refine-workflow", referenceVideos: [{ id: "source", url: originalVideo }] });

        await act(async () => {
            if (action === "repeat") await harness.generateRef.current(result.id, "video", "修复面部细节", "repeat");
            else harness.nodeProps.get(result.id)!.onRetry(result);
        });
        await flushTasks();
        expect(harness.requestVideo).toHaveBeenCalledTimes(2);
        const [config, , images, options] = harness.requestVideo.mock.calls[1];
        expect(config).toMatchObject({ channelId: "face-host", workflowId: "face-refine-workflow" });
        expect(options.referenceVideos).toEqual([expect.objectContaining({ id: "source", url: originalVideo })]);
        expect(images).toEqual([expect.objectContaining({ dataUrl: referenceImage })]);
    });

    for (const mode of ["image", "audio", "video", "text"] as const) {
        for (const kind of ["network", 401, 503] as const) {
            it(`${mode}: keeps the failed result node and Config source details on ${kind} rejection`, async () => {
                const error = failure(kind);
                rejectRequests(error);
                await mount(makeNode(CanvasNodeType.Config, { generationMode: mode }));
                await act(async () => harness.generateRef.current("source", mode, "测试提示词"));
                await flushTasks();
                const nodes = [...harness.nodeProps.values()].map(({ data }) => data);
                const result = nodes.find((node) => node.id !== "source");
                expect(result, "submission must leave a visible result node").toBeDefined();
                expect(result?.metadata?.status).toBe("error");
                expect(result?.metadata?.errorDetails).toContain(error.message);
                expect(result?.metadata?.jobId).toBeUndefined();
                expect(nodes.find((node) => node.id === "source")?.metadata).toMatchObject({ status: "error", errorDetails: expect.stringContaining(error.message) });
            });
        }

        it(`${mode}: settles the reused empty result node on rejected submission`, async () => {
            const error = failure();
            rejectRequests(error);
            await mount(makeNode(nodeTypes[mode]));
            await act(async () => harness.generateRef.current("source", mode, "测试提示词"));
            await flushTasks();
            expect(harness.nodeProps.get("source")?.data.metadata).toMatchObject({ status: "error", errorDetails: expect.stringContaining(error.message) });
            expect(harness.nodeProps.size).toBe(1);
        });

        it(`${mode}: failed retry settles the same node with the actual rejection and no unconfirmed task ID`, async () => {
            const error = failure();
            rejectRequests(error);
            await mount(makeNode(nodeTypes[mode], { status: "error", errorDetails: "之前的错误", effectivePrompt: "保存的请求", generationReferences: [] }));
            await act(async () => { const props = harness.nodeProps.get("source")!; props.onRetry(props.data); });
            await flushTasks();
            expect(harness.nodeProps.get("source")?.data.metadata).toMatchObject({ status: "error", errorDetails: expect.stringContaining(error.message) });
            expect(harness.nodeProps.get("source")?.data.metadata?.jobId).toBeUndefined();
            expect(harness.nodeProps.size).toBe(1);
        });
    }

    it("preserves the successful source while its derived result records the failed request", async () => {
        const content = "data:image/png;base64,AA==";
        await mount(makeNode(CanvasNodeType.Image, { status: "success", content }));
        await act(async () => harness.generateRef.current("source", "image", "测试提示词"));
        await flushTasks();
        expect(harness.nodeProps.get("source")?.data.metadata).toMatchObject({ status: "success", content });
        const result = [...harness.nodeProps.values()].find(({ data }) => data.id !== "source")?.data;
        expect(result?.metadata).toMatchObject({ status: "error", errorDetails: expect.stringContaining("第二台 ComfyUI") });
    });

    it("preserves successful batch content and exposes the failed image's exact cause", async () => {
        const error = failure();
        await mount(makeNode(CanvasNodeType.Config, { count: 2 }));
        harness.requestImage.mockResolvedValueOnce([{ dataUrl: "data:image/png;base64,AA==" }]).mockRejectedValueOnce(error);
        await act(async () => harness.generateRef.current("source", "image", "测试提示词"));
        await flushTasks();
        const result = [...harness.nodeProps.values()].find(({ data }) => data.id !== "source")?.data;
        expect(result?.metadata?.status).toBe("success");
        expect(result?.metadata?.content).toBe("data:image/png;base64,AA==");
        expect(result?.metadata?.errorDetails).toContain(error.message);
        expect(result?.metadata?.images?.map((image) => image.status).sort()).toEqual(["error", "success"]);
    });

    it("retains the confirmed task ID when submission progress precedes a network failure", async () => {
        await mount(makeNode(CanvasNodeType.Config));
        harness.requestImage.mockImplementationOnce(async (_config, _prompt, options) => {
            options.onProgress("submitted", { jobId: "confirmed-job" });
            throw failure();
        });
        await act(async () => harness.generateRef.current("source", "image", "测试提示词"));
        await flushTasks();
        const result = [...harness.nodeProps.values()].find(({ data }) => data.id !== "source")?.data;
        expect(result?.metadata?.status).toBe("error");
        expect(result?.metadata?.jobId).toBeTruthy();
        expect(result?.metadata?.images?.[0]).toMatchObject({ status: "error", jobId: result?.metadata?.jobId });
        expect(useTaskStore.getState().taskRecords[result!.metadata!.jobId!]?.remoteJobId).toBe("confirmed-job");
    });

    it("continues querying the accepted audio task instead of submitting a replacement", async () => {
        await mount(makeNode(CanvasNodeType.Audio, { status: "error", errorDetails: "连接中断", jobId: "accepted-audio", effectivePrompt: "保存的请求", generationReferences: [] }));
        await act(async () => { const props = harness.nodeProps.get("source")!; props.onRetry(props.data); });
        await flushTasks();
        expect(harness.requestAudio).toHaveBeenCalledWith(expect.anything(), expect.any(String), expect.objectContaining({ jobId: "accepted-audio", onProgress: expect.any(Function) }));
        expect(harness.nodeProps.get("source")?.data.metadata).toMatchObject({ status: "error", jobId: "accepted-audio" });
    });

    it("surfaces live progress on the text slot it belongs to", async () => {
        await mount(makeNode(CanvasNodeType.Config, { textCount: 2 }));
        let release: ((value: string) => void) | undefined;
        harness.requestText.mockImplementationOnce(async (_config, _messages, _onDelta, options) => {
            options.onProgress("submitted", { jobId: "text-job" });
            options.onProgress("running", { progressPct: 62, progressNodeClassType: "KSampler", progressNodeStep: 21, progressNodeSteps: 50 });
            return new Promise<string>((resolve) => {
                release = resolve;
            });
        });
        try {
            await act(async () => {
                await harness.generateRef.current("source", "text", "测试提示词");
                await Promise.resolve();
                await new Promise<void>((r) => setTimeout(r, 0));
                await new Promise<void>((r) => setTimeout(r, 0));
            });
            const result = [...harness.nodeProps.values()].find(({ data }) => data.id !== "source")?.data;
            expect(result).toBeDefined();
            const store = useTaskStore.getState();
            const slotTaskIds = store.nodeTaskIds[result!.id] || [];
            expect(slotTaskIds).toHaveLength(2);
            expect(store.taskRecords[slotTaskIds[0]]?.snapshot).toMatchObject({
                phase: "running",
                progressPct: 62,
                progressNode: { classType: "KSampler", step: 21, steps: 50 },
            });
            expect(store.taskRecords[slotTaskIds[1]]?.snapshot.phase).toBe("queued");
            expect(store.taskRecords[slotTaskIds[1]]?.snapshot.progressPct).toBeUndefined();
        } finally {
            release?.("完成");
            await flushTasks();
        }
    });

    it("preserves successful batch text and exposes the failed text's exact cause", async () => {
        const error = failure();
        await mount(makeNode(CanvasNodeType.Config, { textCount: 2 }));
        harness.requestText.mockResolvedValueOnce("成功文本").mockRejectedValueOnce(error);
        await act(async () => harness.generateRef.current("source", "text", "测试提示词"));
        await flushTasks();
        const result = [...harness.nodeProps.values()].find(({ data }) => data.id !== "source")?.data;
        expect(result?.metadata).toMatchObject({ status: "success", content: "成功文本", errorDetails: expect.stringContaining(error.message) });
        expect(result?.metadata?.texts?.map((text) => text.status).sort()).toEqual(["error", "success"]);
    });

    it("successful retry clears the single image slot and Config source failure", async () => {
        await mount(makeNode(CanvasNodeType.Config));
        await act(async () => harness.generateRef.current("source", "image", "测试提示词"));
        await flushTasks();
        const failed = [...harness.nodeProps.values()].find(({ data }) => data.id !== "source")!;
        expect(failed.data.metadata?.images?.[0]?.status).toBe("error");
        harness.requestImage.mockResolvedValueOnce([{ dataUrl: "data:image/png;base64,AA==" }]);
        await act(async () => failed.onRetryBatchImage(failed.data, failed.data.metadata!.images![0].id));
        await flushTasks();
        const recovered = harness.nodeProps.get(failed.data.id)!.data;
        expect(recovered.metadata).toMatchObject({ status: "success", content: "data:image/png;base64,AA==" });
        expect(recovered.metadata?.errorDetails).toBeUndefined();
        expect(recovered.metadata?.images?.[0]?.status).toBe("success");
        expect(recovered.metadata?.images?.[0]?.errorDetails).toBeUndefined();
        expect(harness.nodeProps.get("source")?.data.metadata).toMatchObject({ status: "success" });
        expect(harness.nodeProps.get("source")?.data.metadata?.errorDetails).toBeUndefined();
    });

    for (const mode of ["image", "text"] as const) {
        it(`${mode}: successful whole-node retry replaces the failed slot and clears its error`, async () => {
            await mount(makeNode(CanvasNodeType.Config));
            await act(async () => harness.generateRef.current("source", mode, "测试提示词"));
            await flushTasks();
            const failed = [...harness.nodeProps.values()].find(({ data }) => data.id !== "source")!;
            if (mode === "image") harness.requestImage.mockResolvedValueOnce([{ dataUrl: "data:image/png;base64,AA==" }]);
            else harness.requestText.mockResolvedValueOnce("重新生成成功");
            await act(async () => failed.onRetry(failed.data));
            await flushTasks();
            const recovered = harness.nodeProps.get(failed.data.id)!.data;
            expect(recovered.metadata?.status).toBe("success");
            expect(recovered.metadata?.errorDetails).toBeUndefined();
            const slots = mode === "image" ? recovered.metadata?.images : recovered.metadata?.texts;
            expect(slots).toHaveLength(1);
            expect(slots?.[0]?.status).toBe("success");
            expect(slots?.[0]?.errorDetails).toBeUndefined();
        });
    }
});

const originalVideo = "http://127.0.0.1:8188/view?filename=original.mp4";
const referenceImage = "data:image/png;base64,AA==";
const toolPrompt = "修复面部细节";
const frameModelId = "frame-video-minimax-h3-fp8-4step-pdmd";

function configureVideoTools() {
    harness.config = {
        ...harness.config,
        channelId: "face-host",
        channels: [{
            id: "face-host", name: "人脸与深度主机", baseUrl: "http://127.0.0.1:8188", apiKey: "", apiFormat: "comfyui", models: [],
            workflows: [
                { id: "face-refine-workflow", name: "人脸修复", category: "faceRefine", createdAt: 0, json: { "1": { class_type: "LoadVideo", inputs: { video: "" }, _meta: { title: "ref_video_01" } }, "2": { class_type: "LoadImage", inputs: { image: "" }, _meta: { title: "ref_image_01" } }, "3": { class_type: "Text", inputs: { text: "" }, _meta: { title: "prompt" } } } },
                { id: "depth-video-workflow", name: "深度视频", category: "depthVideo", createdAt: 0, json: { "1": { class_type: "LoadVideo", inputs: { video: "" }, _meta: { title: "ref_video_01" } } } },
            ],
        }],
    };
}

async function mountToolSource(metadata: CanvasNodeData["metadata"] = {}, connectedImage = false) {
    configureVideoTools();
    harness.requestVideo.mockResolvedValue({});
    harness.storeVideo.mockResolvedValue({ url: "http://127.0.0.1:8188/view?filename=refined.mp4", width: 640, height: 360, bytes: 1, mimeType: "video/mp4" });
    const imageNode = { ...makeNode(CanvasNodeType.Image, { content: referenceImage, status: "success" }), id: "reference-image" };
    if (connectedImage) harness.project.connections = [{ id: "image-source", fromNodeId: imageNode.id, toNodeId: "source", kind: "input" }];
    await mount(makeNode(CanvasNodeType.Video, {
        status: "success", content: originalVideo, references: connectedImage ? [] : [referenceImage],
        generationReferences: [{ nodeId: "original-generation-text", kind: "text", text: "原生成过程的文本" }],
        channelId: "face-host", modelId: frameModelId, videoMode: "frame", ...metadata,
    }), connectedImage ? [imageNode] : []);
}

async function executeFaceRefine(prompt = toolPrompt) {
    await act(async () => harness.toolbarProps.onFaceRefine(harness.nodesRef.current.find((node) => node.id === "source")!));
    await act(async () => harness.faceRefineProps.onConfirm({ channelId: "face-host", workflowId: "face-refine-workflow", prompt }));
    await flushTasks();
    return harness.nodesRef.current.find((node) => node.id !== "source" && node.type === CanvasNodeType.Video)!;
}

async function executeDepthVideo() {
    await act(async () => harness.toolbarProps.onDepthVideo(harness.nodesRef.current.find((node) => node.id === "source")!));
    await act(async () => harness.depthVideoProps.onConfirm({ channelId: "face-host", workflowId: "depth-video-workflow" }));
    await flushTasks();
    return harness.nodesRef.current.find((node) => node.id !== "source" && node.type === CanvasNodeType.Video)!;
}

function expectFaceInputs(callIndex: number) {
    const [config, prompt, images, options] = harness.requestVideo.mock.calls[callIndex];
    expect(config).toMatchObject({ channelId: "face-host", workflowId: "face-refine-workflow", videoMode: "omni" });
    expect(prompt).toBe(toolPrompt);
    expect(options.model).not.toBe(frameModelId);
    expect(options.videoMode).toBe("omni");
    expect(options.referenceVideos).toEqual([expect.objectContaining({ id: "source", url: originalVideo })]);
    expect(images).toEqual([expect.objectContaining({ dataUrl: referenceImage })]);
}

describe("video tool operation submission", () => {
    it("face: snapshots actual tool inputs instead of inheriting the source generation", async () => {
        await mountToolSource();
        const result = await executeFaceRefine();
        expect(result.metadata?.generationReferences).toEqual(expect.arrayContaining([
            expect.objectContaining({ kind: "video", nodeId: "source", url: originalVideo }),
            expect.objectContaining({ kind: "image", url: referenceImage }),
        ]));
        expect(result.metadata?.generationReferences?.some((reference) => reference.nodeId === "original-generation-text")).toBe(false);
        expect(result.metadata?.modelId).toBeUndefined();
        expectFaceInputs(0);
    });

    for (const connectedImage of [false, true]) {
        it(`face: repeats a frame-model source with ${connectedImage ? "connected" : "metadata"} images through the selected tool`, async () => {
            await mountToolSource({}, connectedImage);
            const result = await executeFaceRefine();
            await act(async () => harness.generateRef.current(result.id, "video", toolPrompt, "repeat"));
            await flushTasks();
            expect(harness.requestVideo).toHaveBeenCalledTimes(2);
            expectFaceInputs(1);
        });
    }

    it("face: retry after the first failed submission retains the original video and image", async () => {
        await mountToolSource();
        harness.requestVideo.mockRejectedValueOnce(failure(503));
        const failed = await executeFaceRefine();
        expect(failed.metadata).toMatchObject({ status: "error", errorDetails: expect.stringContaining("503") });
        await act(async () => harness.nodeProps.get(failed.id)!.onRetry(failed));
        await flushTasks();
        expect(harness.requestVideo).toHaveBeenCalledTimes(2);
        expectFaceInputs(1);
        expect(harness.nodesRef.current.find((node) => node.id === failed.id)?.metadata?.status).toBe("success");
    });

    it("face: the panel's new submission after failure retains metadata-only reference images", async () => {
        await mountToolSource();
        harness.requestVideo.mockRejectedValueOnce(failure(503));
        const failed = await executeFaceRefine();
        expect(failed.metadata?.status).toBe("error");
        await act(async () => harness.generateRef.current(failed.id, "video", toolPrompt));
        await flushTasks();
        expect(harness.requestVideo).toHaveBeenCalledTimes(2);
        expectFaceInputs(1);
        expect(harness.nodesRef.current.find((node) => node.id === failed.id)?.metadata?.status).toBe("success");
    });

    it("face: filling the draft prompt preserves its metadata-only reference image", async () => {
        await mountToolSource();
        const draft = await executeFaceRefine("");
        expect(harness.requestVideo).not.toHaveBeenCalled();
        await act(async () => harness.generateRef.current(draft.id, "video", toolPrompt));
        await flushTasks();
        expect(harness.requestVideo).toHaveBeenCalledTimes(1);
        expectFaceInputs(0);
    });

    it("face: a newly connected image takes priority over the failed operation's metadata-only image", async () => {
        await mountToolSource();
        harness.requestVideo.mockRejectedValueOnce(failure(503));
        const failed = await executeFaceRefine();
        const replacementImage = "data:image/png;base64,AQ==";
        const image = { ...makeNode(CanvasNodeType.Image, { content: replacementImage, status: "success" }), id: "replacement-reference-image" };
        await act(async () => {
            harness.setNodes((nodes) => [...nodes, image]);
            harness.setConnections((connections) => [...connections, { id: "replacement-reference-link", fromNodeId: image.id, toNodeId: failed.id, kind: "input" }]);
        });
        await act(async () => harness.generateRef.current(failed.id, "video", toolPrompt));
        await flushTasks();
        expect(harness.requestVideo).toHaveBeenCalledTimes(2);
        expect(harness.requestVideo.mock.calls[1][2]).toEqual([expect.objectContaining({ id: image.id, dataUrl: replacementImage })]);
    });

    it("face: disconnecting a canvas image does not silently restore it from the failed operation's snapshot", async () => {
        await mountToolSource({}, true);
        harness.requestVideo.mockRejectedValueOnce(failure(503));
        const failed = await executeFaceRefine();
        await act(async () => harness.setConnections((connections) => connections.filter((connection) => connection.fromNodeId !== "reference-image" || connection.toNodeId !== failed.id)));
        expect(harness.nodesRef.current.some((node) => node.id === "reference-image")).toBe(true);
        await act(async () => harness.generateRef.current(failed.id, "video", toolPrompt));
        await flushTasks();
        expect(harness.requestVideo).toHaveBeenCalledTimes(1);
        expect(harness.nodesRef.current.find((node) => node.id === failed.id)?.metadata).toMatchObject({ status: "error", errorDetails: expect.any(String) });
    });

    it("face: a missing saved image remains an explicit error instead of receiving a fabricated fixture image", async () => {
        await mountToolSource({}, true);
        const result = await executeFaceRefine();
        await act(async () => harness.setNodes((nodes) => nodes.map((node) => node.id === result.id ? { ...node, metadata: { ...node.metadata, generationReferences: node.metadata?.generationReferences?.map((reference) => reference.kind === "image" ? { ...reference, storageKey: "image:missing", url: undefined } : reference) } } : node)));
        const current = harness.nodesRef.current.find((node) => node.id === result.id)!;
        await act(async () => harness.nodeProps.get(result.id)!.onRetry(current));
        await flushTasks();
        expect(harness.requestVideo).toHaveBeenCalledTimes(1);
        expect(harness.nodesRef.current.find((node) => node.id === result.id)?.metadata).toMatchObject({ status: "error", errorDetails: expect.any(String), content: result.metadata?.content });
    });

    it("face: a successful result keeps its video and a persistent error when repeat cannot restore its saved image", async () => {
        await mountToolSource({}, true);
        const result = await executeFaceRefine();
        await act(async () => harness.setNodes((nodes) => nodes.map((node) => node.id === result.id ? { ...node, metadata: { ...node.metadata, generationReferences: node.metadata?.generationReferences?.map((reference) => reference.kind === "image" ? { ...reference, storageKey: "image:missing", url: undefined } : reference) } } : node)));
        await act(async () => harness.generateRef.current(result.id, "video", toolPrompt, "repeat"));
        await flushTasks();
        expect(harness.requestVideo).toHaveBeenCalledTimes(1);
        expect(harness.nodesRef.current.find((node) => node.id === result.id)?.metadata).toMatchObject({ status: "error", errorDetails: expect.any(String), content: result.metadata?.content });
    });

    for (const tool of ["face", "depth"] as const) {
        it(`${tool}: resumes an accepted task after inputs disappear without reading or uploading them again`, async () => {
            await mountToolSource({}, true);
            harness.requestVideo.mockImplementationOnce(async (_config, _prompt, _images, options) => {
                options.onProgress("submitted", { jobId: `accepted-${tool}` });
                throw failure();
            });
            const failed = tool === "face" ? await executeFaceRefine() : await executeDepthVideo();
            expect(failed.metadata?.status).toBe("error");
            expect(failed.metadata?.jobId).toBeTruthy();
            expect(useTaskStore.getState().taskRecords[failed.metadata!.jobId!]?.remoteJobId).toBe(`accepted-${tool}`);
            await act(async () => {
                harness.setNodes(() => [{ ...failed, metadata: { ...failed.metadata, generationReferences: failed.metadata?.generationReferences?.map((reference) => ({ ...reference, url: undefined, storageKey: `${reference.kind}:missing` })) } }]);
                harness.setConnections(() => []);
            });
            harness.storedImages.clear();
            harness.readImage.mockClear();
            harness.uploadImage.mockClear();
            await act(async () => harness.nodeProps.get(failed.id)!.onRetry(harness.nodesRef.current[0]));
            await flushTasks();
            expect(harness.requestVideo).toHaveBeenCalledTimes(2);
            const [, , images, options] = harness.requestVideo.mock.calls[1];
            expect(options).toMatchObject({ jobId: `accepted-${tool}`, referenceVideos: [], referenceAudios: [] });
            expect(images).toEqual([]);
            expect(harness.readImage).not.toHaveBeenCalled();
            expect(harness.uploadImage).not.toHaveBeenCalled();
            expect(harness.nodesRef.current[0].metadata).toMatchObject({ status: "success" });
        });

        it(`${tool}: repeating a successful repeat keeps the original inputs and sibling connections`, async () => {
            await mountToolSource({}, true);
            const first = tool === "face" ? await executeFaceRefine() : await executeDepthVideo();
            const prompt = tool === "face" ? toolPrompt : "";
            const beforeRepeat = new Set(harness.nodesRef.current.map((node) => node.id));
            await act(async () => harness.generateRef.current(first.id, "video", prompt, "repeat"));
            await flushTasks();
            const second = harness.nodesRef.current.find((node) => !beforeRepeat.has(node.id))!;
            expect(second.metadata?.status).toBe("success");
            const beforeSecondRepeat = new Set(harness.nodesRef.current.map((node) => node.id));
            await act(async () => harness.generateRef.current(second.id, "video", prompt, "repeat"));
            await flushTasks();
            const third = harness.nodesRef.current.find((node) => !beforeSecondRepeat.has(node.id))!;
            expect(third.metadata?.status).toBe("success");
            expect(harness.requestVideo).toHaveBeenCalledTimes(3);
            if (tool === "face") expectFaceInputs(2);
            else expect(harness.requestVideo.mock.calls[2][3].referenceVideos).toEqual([expect.objectContaining({ id: "source", url: originalVideo })]);
            const parents = harness.connectionsRef.current.filter((connection) => connection.toNodeId === third.id).map((connection) => connection.fromNodeId).sort();
            expect(parents).toEqual(tool === "face" ? ["reference-image", "source"] : ["source"]);
            expect(third.metadata?.generationReferences).toEqual(first.metadata?.generationReferences);
        });
    }

    it("face: a draft accepts newly connected images and its original video before manual submission", async () => {
        await mountToolSource({ references: [], generationReferences: [] });
        const draft = await executeFaceRefine();
        expect(harness.requestVideo).not.toHaveBeenCalled();
        const image = { ...makeNode(CanvasNodeType.Image, { content: referenceImage, status: "success" }), id: "new-reference-image" };
        await act(async () => {
            harness.setNodes((nodes) => [...nodes, image]);
            harness.setConnections((connections) => [...connections, { id: "new-reference-link", fromNodeId: image.id, toNodeId: draft.id, kind: "input" }]);
        });
        await act(async () => harness.generateRef.current(draft.id, "video", toolPrompt));
        await flushTasks();
        expect(harness.requestVideo).toHaveBeenCalledTimes(1);
        expectFaceInputs(0);
    });

    it("face: a draft missing its original video records an error without submitting an empty tool request", async () => {
        await mountToolSource({ references: [], generationReferences: [] });
        const draft = await executeFaceRefine();
        const image = { ...makeNode(CanvasNodeType.Image, { content: referenceImage, status: "success" }), id: "new-reference-image" };
        await act(async () => {
            harness.setNodes((nodes) => [...nodes.filter((node) => node.id !== "source"), image]);
            harness.setConnections(() => [{ id: "new-reference-link", fromNodeId: image.id, toNodeId: draft.id, kind: "input" }]);
        });
        await act(async () => harness.generateRef.current(draft.id, "video", toolPrompt));
        await flushTasks();
        expect(harness.requestVideo).not.toHaveBeenCalled();
        expect(harness.nodesRef.current.find((node) => node.id === draft.id)?.metadata).toMatchObject({ status: "error", errorDetails: expect.any(String) });
    });

    it("depth: snapshots the original video without inherited image, text or frame-model inputs", async () => {
        await mountToolSource();
        const result = await executeDepthVideo();
        expect(result.metadata?.generationReferences).toEqual([expect.objectContaining({ kind: "video", nodeId: "source", url: originalVideo })]);
        expect(result.metadata?.modelId).toBeUndefined();
        const [config, prompt, images, options] = harness.requestVideo.mock.calls[0];
        expect(config).toMatchObject({ channelId: "face-host", workflowId: "depth-video-workflow" });
        expect(prompt).toBe("");
        expect(images).toEqual([]);
        expect(options.referenceVideos).toEqual([expect.objectContaining({ id: "source", url: originalVideo })]);
    });

    for (const action of ["repeat", "retry"] as const) {
        it(`depth: ${action} preserves the original video with an empty prompt`, async () => {
            await mountToolSource({ prompt: "", effectivePrompt: "", references: [], generationReferences: [] });
            if (action === "retry") harness.requestVideo.mockRejectedValueOnce(failure(503));
            const result = await executeDepthVideo();
            await act(async () => {
                if (action === "repeat") await harness.generateRef.current(result.id, "video", "", "repeat");
                else harness.nodeProps.get(result.id)!.onRetry(result);
            });
            await flushTasks();
            expect(harness.requestVideo).toHaveBeenCalledTimes(2);
            const [config, prompt, images, options] = harness.requestVideo.mock.calls[1];
            expect(config).toMatchObject({ channelId: "face-host", workflowId: "depth-video-workflow", videoMode: "omni" });
            expect(prompt).toBe("");
            expect(images).toEqual([]);
            expect(options.model).not.toBe(frameModelId);
            expect(options.referenceVideos).toEqual([expect.objectContaining({ id: "source", url: originalVideo })]);
        });
    }

    describe("task store integration for multimodal nodes", () => {
        it("video: registers task in useTaskStore on submission and updates live progress", async () => {
            const videoNode = makeNode(CanvasNodeType.Video, { prompt: "生成的视频提示词", content: undefined, status: "idle" });
            await mount(videoNode);
            harness.requestVideo.mockImplementation(async (_config: any, _prompt: any, _refs: any, options: any) => {
                options?.onProgress?.("submitted", { jobId: "job-video-123" });
                options?.onProgress?.("pending", { queuePosition: 2 });
                options?.onProgress?.("running", { progressPct: 45, progressNodeClassType: "KSampler", progressNodeStep: 9, progressNodeSteps: 20 });
                return { url: "http://127.0.0.1:8188/view?filename=test.mp4" };
            });
            harness.storeVideo.mockResolvedValue({ url: "http://127.0.0.1:8188/view?filename=test.mp4", storageKey: "store-key-1" });

            await act(async () => {
                await harness.generateRef.current(videoNode.id, "video", "生成的视频提示词");
            });
            await flushTasks();

            const store = useTaskStore.getState();
            const taskId = store.nodeTaskMap[videoNode.id];
            expect(taskId).toBeTruthy();
            const record = store.taskRecords[taskId];
            expect(record).toBeDefined();
            expect(record.remoteJobId).toBe("job-video-123");
            expect(record.nodeType).toBe("video");
            expect(record.promptDigest).toBe("生成的视频提示词");
            expect(record.snapshot.phase).toBe("success");
            expect(record.snapshot.artifacts).toEqual([
                expect.objectContaining({ type: "video", url: "http://127.0.0.1:8188/view?filename=test.mp4" }),
            ]);
        });

        it("audio: registers task in useTaskStore and settles on success", async () => {
            const { storeGeneratedAudio } = await import("@/services/api/audio");
            vi.mocked(storeGeneratedAudio).mockResolvedValueOnce({ url: "http://127.0.0.1:8188/view?filename=test.mp3", storageKey: "audio-key-1" } as any);
            const audioNode = makeNode(CanvasNodeType.Audio, { prompt: "测试音频提示词", content: undefined, status: "idle" });
            await mount(audioNode);
            harness.requestAudio.mockImplementation(async (_config: any, _prompt: any, options: any) => {
                options?.onProgress?.("submitted", { jobId: "job-audio-456" });
                options?.onProgress?.("running", { progressPct: 80 });
                return { blob: new Blob(["audio-data"]), jobId: "job-audio-456", seed: 12345 };
            });

            await act(async () => {
                await harness.generateRef.current(audioNode.id, "audio", "测试音频提示词");
            });
            await flushTasks();

            const store = useTaskStore.getState();
            const taskId = store.nodeTaskMap[audioNode.id];
            expect(taskId).toBeTruthy();
            const record = store.taskRecords[taskId];
            expect(record).toBeDefined();
            expect(record.remoteJobId).toBe("job-audio-456");
            expect(record.nodeType).toBe("audio");
            expect(record.snapshot.phase).toBe("success");
            expect(record.snapshot.artifacts).toEqual([
                expect.objectContaining({ type: "audio", url: "http://127.0.0.1:8188/view?filename=test.mp3" }),
            ]);
        });
    });

    describe("per-host serial queue, busy slot guard, and deletion cascade cancellation", () => {
        it("splits 1:N batch image generation into N independent serialized tasks on the same Compute Host", async () => {
            await mount(makeNode(CanvasNodeType.Config, { count: 3 }));
            const deferredResolvers: Array<(val: any) => void> = [];
            harness.requestImage.mockImplementation(
                () =>
                    new Promise((resolve) => {
                        deferredResolvers.push(resolve);
                    }),
            );

            await act(async () => {
                await harness.generateRef.current("source", "image", "三张串联生成");
                await Promise.resolve();
                await new Promise<void>((r) => setTimeout(r, 0));
            });

            const result = [...harness.nodeProps.values()].find(({ data }) => data.id !== "source")!.data;
            const taskIds = useTaskStore.getState().nodeTaskIds[result.id] || [];
            expect(taskIds).toHaveLength(3);
            expect(maxConcurrentObserved).toBe(1);
            expect(deferredResolvers).toHaveLength(1);
            expect(useTaskStore.getState().taskRecords[taskIds[1]]?.snapshot.phase).toBe("queued");
            expect(useTaskStore.getState().taskRecords[taskIds[2]]?.snapshot.phase).toBe("queued");

            // Resolve 1st slot -> settles incrementally while 2nd starts
            deferredResolvers[0]([{ dataUrl: "data:image/png;base64,ONE=" }]);
            await act(async () => {
                await Promise.resolve();
                await new Promise<void>((r) => setTimeout(r, 0));
                await new Promise<void>((r) => setTimeout(r, 0));
            });
            expect(maxConcurrentObserved).toBe(1);
            expect(deferredResolvers).toHaveLength(2);
            expect(harness.nodeProps.get(result.id)?.data.metadata?.images?.[0]?.status).toBe("success");
            expect(harness.nodeProps.get(result.id)?.data.metadata?.images?.[1]?.status).toBe("loading");

            deferredResolvers[1]([{ dataUrl: "data:image/png;base64,TWO=" }]);
            await act(async () => {
                await Promise.resolve();
                await new Promise<void>((r) => setTimeout(r, 0));
                await new Promise<void>((r) => setTimeout(r, 0));
            });
            expect(deferredResolvers).toHaveLength(3);

            deferredResolvers[2]([{ dataUrl: "data:image/png;base64,THREE=" }]);
            await flushTasks();

            expect(maxConcurrentObserved).toBe(1);
            const settled = harness.nodeProps.get(result.id)!.data;
            expect(settled.metadata?.status).toBe("success");
            expect(settled.metadata?.images?.map((img) => img.status)).toEqual(["success", "success", "success"]);
        });

        it("blocks duplicate in-place enqueue on a loading empty node while derived child nodes enqueue freely", async () => {
            await mount(makeNode(CanvasNodeType.Image, { content: undefined, status: "idle" }));
            let releaseInPlace: ((val: any) => void) | undefined;
            harness.requestImage.mockImplementationOnce(
                () =>
                    new Promise((resolve) => {
                        releaseInPlace = resolve;
                    }),
            );

            await act(async () => {
                await harness.generateRef.current("source", "image", "第一次原地生成");
                await Promise.resolve();
                await new Promise<void>((r) => setTimeout(r, 0));
            });

            expect(useTaskStore.getState().nodeTaskIds["source"]).toHaveLength(1);

            // Second trigger on the same empty node should warn and not enqueue another task
            await act(async () => {
                await harness.generateRef.current("source", "image", "重复覆盖触发");
            });
            expect(harness.message.warning).toHaveBeenCalled();
            expect(useTaskStore.getState().nodeTaskIds["source"]).toHaveLength(1);

            releaseInPlace?.([{ dataUrl: "data:image/png;base64,DONE=" }]);
            await flushTasks();

            // Now source is completed -> triggering again derives a new child node without blocking
            harness.requestImage.mockResolvedValueOnce([{ dataUrl: "data:image/png;base64,CHILD=" }]);
            await act(async () => {
                await harness.generateRef.current("source", "image", "派生子节点");
            });
            await flushTasks();
            expect(harness.nodesRef.current).toHaveLength(2);
        });

        it("cascade-cancels all 1:N unsettled tasks when deleting a loading node", async () => {
            await mount(makeNode(CanvasNodeType.Config, { count: 2 }));
            harness.requestImage.mockImplementation(
                (_config: any, _prompt: any, options: any) =>
                    new Promise((_resolve, reject) => {
                        options.onProgress?.("submitted", { jobId: "remote-active-1" });
                        options.signal?.addEventListener("abort", () => {
                            reject(new DOMException("Aborted", "AbortError"));
                        });
                    }),
            );

            await act(async () => {
                await harness.generateRef.current("source", "image", "待删除批量任务");
                await Promise.resolve();
                await new Promise<void>((r) => setTimeout(r, 0));
            });

            const result = [...harness.nodeProps.values()].find(({ data }) => data.id !== "source")!.data;
            const taskIdsBeforeDelete = [...(useTaskStore.getState().nodeTaskIds[result.id] || [])];
            expect(taskIdsBeforeDelete).toHaveLength(2);

            await act(async () => {
                window.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete" }));
                await Promise.resolve();
                await new Promise<void>((r) => setTimeout(r, 0));
            });

            expect(harness.nodesRef.current.some((n) => n.id === result.id)).toBe(false);
            expect(canceledRemoteIds).toEqual(["remote-active-1"]);
            for (const tid of taskIdsBeforeDelete) {
                const phase = useTaskStore.getState().taskRecords[tid]?.snapshot.phase;
                expect(phase).toBe("cancelled");
            }
        });
    });
});
