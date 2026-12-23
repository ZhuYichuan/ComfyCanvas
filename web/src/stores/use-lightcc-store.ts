import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { localForageStorage } from "@/lib/localforage-storage";
import { checkComfyuiConnection } from "@/services/api/comfyui";
import {
    cancelLightccTimedStop,
    checkLightccApplicationStatus,
    createLightccApplication,
    destroyLightccApplication,
    fetchLightccApplicationDetails,
    fetchLightccApplications,
    fetchLightccBalance,
    formatLightccDateTime,
    getLightccStatusLabel,
    isLightccTransitionalStatus,
    normalizeLightccAppUrl,
    resolveLightccAppUrl,
    setLightccTimedStop,
    startLightccApplication,
    stopLightccApplication,
    viewLightccTimedStop,
    type LightccApplication,
    type LightccBalance,
    type LightccCreateApplicationParams,
} from "@/services/api/lightcc";
import {
    createBuiltinModelChannel,
    createModelChannel,
    decodeChannelModel,
    encodeChannelModel,
    useConfigStore,
    type ManagedCloudProviderMeta,
    type ModelChannel,
} from "@/stores/use-config-store";
import { isUnsettledPhase, useTaskStore } from "@/stores/canvas/use-task-store";

export const LIGHTCC_STORE_KEY = "infinite-canvas:lightcc_store";

export class LightccChannelUnavailableError extends Error {
    appId: string;
    channelId: string;
    instanceStatus: string;
    canStart: boolean;

    constructor(message: string, params: { appId: string; channelId: string; instanceStatus: string; canStart: boolean }) {
        super(message);
        this.name = "LightccChannelUnavailableError";
        this.appId = params.appId;
        this.channelId = params.channelId;
        this.instanceStatus = params.instanceStatus;
        this.canStart = params.canStart;
    }
}

export function isLightccManagedChannel(channel?: Partial<ModelChannel> | null): channel is ModelChannel & { cloudProvider: ManagedCloudProviderMeta } {
    return Boolean(channel?.cloudProvider?.provider === "lightcc" && channel.cloudProvider.appId);
}

/**
 * 在提交生成前校验 LightCC 受管渠道的实例状态。
 * 遵循 Fail-loud 原则：实例未运行时绝不静默开机扣费，立即抛出带状态与可执行动作的领域错误。
 */
export function assertLightccChannelReady(channel?: ModelChannel | null, liveApps?: LightccApplication[]): void {
    if (!isLightccManagedChannel(channel)) return;
    const { appId } = channel.cloudProvider;
    const live = liveApps?.find((item) => item.aId === appId);
    const status = String(live?.aStatus ?? channel.cloudProvider.status ?? "");

    if (status === "2") {
        throw new LightccChannelUnavailableError(
            `LightCC 实例「${channel.name}」当前已关机，请先手动开机后再生成（系统不会自动开机扣费）。`,
            { appId, channelId: channel.id, instanceStatus: status, canStart: true },
        );
    }
    if (status === "0" || status === "3" || status === "8") {
        throw new LightccChannelUnavailableError(
            `LightCC 实例「${channel.name}」当前${getLightccStatusLabel(status)}，请等待就绪后再生成。`,
            { appId, channelId: channel.id, instanceStatus: status, canStart: false },
        );
    }
    if (status === "4") {
        throw new LightccChannelUnavailableError(
            `LightCC 实例「${channel.name}」正在关机中，如需继续使用请待关机完成后重新开机。`,
            { appId, channelId: channel.id, instanceStatus: status, canStart: false },
        );
    }
    if (status === "6") {
        throw new LightccChannelUnavailableError(
            `LightCC 实例「${channel.name}」已在云端销毁，请在渠道设置中重新绑定或创建新实例。`,
            { appId, channelId: channel.id, instanceStatus: status, canStart: false },
        );
    }
    if (status === "7") {
        throw new LightccChannelUnavailableError(
            `LightCC 实例「${channel.name}」当前状态异常，请先在 LightCC 渠道面板检查实例状态。`,
            { appId, channelId: channel.id, instanceStatus: status, canStart: true },
        );
    }
    const url = (channel.comfyuiProxyUrl || channel.baseUrl || "").trim();
    if (!url) {
        throw new LightccChannelUnavailableError(
            `LightCC 实例「${channel.name}」尚未同步到可用的 ComfyUI 访问地址，请先刷新实例状态或开机。`,
            { appId, channelId: channel.id, instanceStatus: status || "5", canStart: status === "2" },
        );
    }
}

export function buildLightccChannelName(app: Pick<LightccApplication, "aApplicationName" | "gpuModel" | "aGpuNumbers" | "aId">): string {
    const customName = (app.aApplicationName || "").trim();
    if (customName) return `LightCC · ${customName}`;
    const gpu = (app.gpuModel || "GPU").trim();
    const count = app.aGpuNumbers && app.aGpuNumbers > 1 ? `×${app.aGpuNumbers}` : "";
    const shortId = app.aId.slice(-4);
    return `LightCC · ${gpu}${count} (${shortId})`;
}

export function upsertLightccManagedChannel(
    app: LightccApplication,
    options?: {
        appUrl?: string;
        timedStopAt?: string | null;
        comfyuiReady?: boolean;
        setAsDefault?: boolean;
    },
): ModelChannel {
    const configState = useConfigStore.getState();
    const channels = configState.config.channels || [];
    const existing = channels.find((c) => c.cloudProvider?.provider === "lightcc" && c.cloudProvider.appId === app.aId);
    const resolvedUrl = normalizeLightccAppUrl(options?.appUrl ?? app.appLink ?? existing?.comfyuiProxyUrl ?? existing?.baseUrl);
    const now = Date.now();

    const cloudProvider: ManagedCloudProviderMeta = {
        provider: "lightcc",
        appId: app.aId,
        gpuModel: app.gpuModel ?? existing?.cloudProvider?.gpuModel,
        gpuCount: app.aGpuNumbers ?? existing?.cloudProvider?.gpuCount,
        imageId: app.aImageId ?? existing?.cloudProvider?.imageId,
        imageTitle: app.imageTitle ?? existing?.cloudProvider?.imageTitle,
        billingMode: app.aBillingMode ?? existing?.cloudProvider?.billingMode,
        rentalPrice: app.sRentalPrice ?? existing?.cloudProvider?.rentalPrice,
        status: String(app.aStatus ?? existing?.cloudProvider?.status ?? "5"),
        timedStopAt: options?.timedStopAt !== undefined ? options.timedStopAt : (app.timedStopAt ?? existing?.cloudProvider?.timedStopAt ?? null),
        comfyuiReady: options?.comfyuiReady !== undefined ? options.comfyuiReady : (app.aStatus === "1" ? existing?.cloudProvider?.comfyuiReady : false),
        lastSyncedAt: now,
    };

    let targetChannel: ModelChannel;
    let nextChannels: ModelChannel[];

    if (existing) {
        targetChannel = {
            ...existing,
            baseUrl: resolvedUrl || existing.baseUrl,
            comfyuiProxyUrl: resolvedUrl || existing.comfyuiProxyUrl,
            cloudProvider,
        };
        nextChannels = channels.map((c) => (c.id === existing.id ? targetChannel : c));
    } else {
        targetChannel = createModelChannel({
            id: `lightcc-${app.aId}`,
            name: buildLightccChannelName(app),
            baseUrl: resolvedUrl,
            comfyuiProxyUrl: resolvedUrl,
            comfyuiProxyToken: "",
            apiKey: "",
            cloudProvider,
        });
        nextChannels = [...channels, targetChannel];
    }

    if (options?.setAsDefault) {
        nextChannels = [targetChannel, ...nextChannels.filter((c) => c.id !== targetChannel.id)];
    }

    configState.setConfig({
        ...configState.config,
        channels: nextChannels,
        ...(options?.setAsDefault
            ? {
                  channelId: targetChannel.id,
                  baseUrl: targetChannel.baseUrl || configState.config.baseUrl,
              }
            : {}),
    });

    return targetChannel;
}

function cancelUnsettledTasksForChannels(removedIds: Set<string>): void {
    const taskState = useTaskStore.getState();
    const records = Object.values(taskState.taskRecords || {});
    for (const rec of records) {
        if (rec.channelId && removedIds.has(rec.channelId) && isUnsettledPhase(rec.snapshot.phase)) {
            taskState.setTaskSnapshot(
                rec.taskId,
                {
                    ...rec.snapshot,
                    phase: "cancelled",
                    queuePosition: undefined,
                    error: "关联 LightCC 实例已销毁，任务已自动取消",
                },
                rec.nodeId,
            );
        }
    }
}

function buildFallbackChannelPatch(
    config: ReturnType<typeof useConfigStore.getState>["config"],
    remaining: ModelChannel[],
    removedIds: Set<string>,
) {
    const fallback = remaining[0];
    const fallbackUrl = (fallback.comfyuiProxyUrl || fallback.baseUrl || "").trim().replace(/\/+$/, "");
    const shouldSwitchDefault = !config.channelId || removedIds.has(config.channelId) || !remaining.some((c) => c.id === config.channelId);

    const remapModel = (value: string | undefined, matcher: (m: ModelChannel["models"][number]) => boolean) => {
        if (!value) return value;
        const decoded = decodeChannelModel(value);
        if (!decoded.channelId || !removedIds.has(decoded.channelId)) return value;
        const targetModel = fallback.models.find(matcher);
        return targetModel ? encodeChannelModel(fallback.id, targetModel.name) : "";
    };

    const t2iMatch = (m: ModelChannel["models"][number]) => m.name === "ComfyUI T2I" || m.capability === "image";
    const videoMatch = (m: ModelChannel["models"][number]) => m.name === "ComfyUI Video" || m.capability === "video";
    const textMatch = (m: ModelChannel["models"][number]) => m.name === "ComfyUI LLM" || m.capability === "text";

    return {
        ...(shouldSwitchDefault
            ? {
                  channelId: fallback.id,
                  baseUrl: fallbackUrl || config.baseUrl,
              }
            : {}),
        model: remapModel(config.model, t2iMatch),
        imageModel: remapModel(config.imageModel, t2iMatch),
        videoModel: remapModel(config.videoModel, videoMatch),
        textModel: remapModel(config.textModel, textMatch),
    };
}

/**
 * 将已拉取的最新 LightCC 实例状态批量回写到本地所有已绑定的 Managed Channel：
 * - 远端已不存在或状态为 "6"（已销毁）时，单向级联移除本地对应受管渠道、回退默认渠道并取消未终结任务；
 * - 其余实例仅同步最新地址与状态，不覆盖用户自定义工作流。
 */
export function syncManagedChannelsFromApplications(apps: LightccApplication[]): ModelChannel[] {
    const configState = useConfigStore.getState();
    const { config } = configState;
    const channels = config.channels || [];
    let changed = false;
    const appMap = new Map(apps.map((app) => [app.aId, app]));
    const now = Date.now();
    const removedChannels: ModelChannel[] = [];
    const remaining: ModelChannel[] = [];

    for (const channel of channels) {
        if (!isLightccManagedChannel(channel)) {
            remaining.push(channel);
            continue;
        }
        const app = appMap.get(channel.cloudProvider.appId);
        if (!app || String(app.aStatus) === "6") {
            changed = true;
            removedChannels.push(channel);
            continue;
        }

        const nextUrl = normalizeLightccAppUrl(app.appLink) || channel.comfyuiProxyUrl || channel.baseUrl;
        const nextStatus = String(app.aStatus);
        const nextReady = nextStatus === "1" ? channel.cloudProvider.comfyuiReady : false;
        const nextTimedStop = app.timedStopAt !== undefined ? app.timedStopAt : channel.cloudProvider.timedStopAt;

        if (
            nextUrl !== channel.baseUrl ||
            nextStatus !== channel.cloudProvider.status ||
            nextReady !== channel.cloudProvider.comfyuiReady ||
            nextTimedStop !== channel.cloudProvider.timedStopAt
        ) {
            changed = true;
            remaining.push({
                ...channel,
                baseUrl: nextUrl,
                comfyuiProxyUrl: nextUrl,
                cloudProvider: {
                    ...channel.cloudProvider,
                    gpuModel: app.gpuModel ?? channel.cloudProvider.gpuModel,
                    gpuCount: app.aGpuNumbers ?? channel.cloudProvider.gpuCount,
                    imageId: app.aImageId ?? channel.cloudProvider.imageId,
                    imageTitle: app.imageTitle ?? channel.cloudProvider.imageTitle,
                    billingMode: app.aBillingMode ?? channel.cloudProvider.billingMode,
                    rentalPrice: app.sRentalPrice ?? channel.cloudProvider.rentalPrice,
                    status: nextStatus,
                    timedStopAt: nextTimedStop ?? null,
                    comfyuiReady: nextReady,
                    lastSyncedAt: now,
                },
            });
        } else {
            remaining.push(channel);
        }
    }

    if (changed) {
        const finalChannels = remaining.length > 0 ? remaining : [createBuiltinModelChannel()];
        const removedIds = new Set(removedChannels.map((c) => c.id));
        const fallbackPatch = removedChannels.length > 0 ? buildFallbackChannelPatch(config, finalChannels, removedIds) : {};
        configState.setConfig({
            ...config,
            ...fallbackPatch,
            channels: finalChannels,
        });
        if (removedIds.size > 0) {
            cancelUnsettledTasksForChannels(removedIds);
        }
    }

    return removedChannels;
}

type LightccBlockedSubmission = {
    appId: string;
    channelId: string;
    instanceStatus: string;
    canStart: boolean;
    message: string;
    timestamp: number;
};

type LightccStoreState = {
    apiKey: string;
    balance: LightccBalance | null;
    applications: LightccApplication[];
    loading: boolean;
    busyAppIds: Record<string, boolean>;
    lastError: string | null;
    lastSyncedAt: number | null;
    rechargeModalOpen: boolean;
    blockedSubmission: LightccBlockedSubmission | null;

    setRechargeModalOpen: (open: boolean) => void;
    notifyBlockedSubmission: (error: LightccChannelUnavailableError) => void;
    clearBlockedSubmission: () => void;
    verifyAndSaveApiKey: (apiKey: string) => Promise<void>;
    clearApiKey: () => void;
    refreshBalance: () => Promise<LightccBalance | null>;
    refreshApplications: () => Promise<LightccApplication[]>;
    refreshAll: () => Promise<void>;
    probeAndSyncInstance: (appId: string, options?: { setAsDefault?: boolean }) => Promise<{ channel: ModelChannel; comfyuiReady: boolean }>;
    bindInstance: (app: LightccApplication, options?: { setAsDefault?: boolean }) => Promise<{ channel: ModelChannel; comfyuiReady: boolean }>;
    startInstance: (appId: string, autoStopHours?: number | null) => Promise<void>;
    stopInstance: (appId: string) => Promise<void>;
    destroyInstance: (appId: string) => Promise<void>;
    scheduleTimedStop: (appId: string, hoursFromNow: number) => Promise<string>;
    clearTimedStop: (appId: string) => Promise<void>;
    createAndBindInstance: (params: LightccCreateApplicationParams, autoStopHours?: number | null) => Promise<string>;
};

const activeReadyWatchers = new Map<string, number>();

function stopReadyWatcher(appId: string) {
    const timer = activeReadyWatchers.get(appId);
    if (timer !== undefined) {
        window.clearTimeout(timer);
        activeReadyWatchers.delete(appId);
    }
}

export const useLightccStore = create<LightccStoreState>()(
    persist(
        (set, get) => {
            const setAppBusy = (appId: string, busy: boolean) =>
                set((state) => {
                    const next = { ...state.busyAppIds };
                    if (busy) next[appId] = true;
                    else delete next[appId];
                    return { busyAppIds: next };
                });

            const scheduleReadinessPoll = (appId: string, attempt = 0) => {
                if (typeof window === "undefined") return;
                stopReadyWatcher(appId);
                if (attempt >= 36) return; // 最长轮询约 3 分钟 (36 * 5s)
                const timer = window.setTimeout(async () => {
                    activeReadyWatchers.delete(appId);
                    const { apiKey } = get();
                    if (!apiKey.trim()) return;
                    try {
                        const result = await get().probeAndSyncInstance(appId);
                        const status = result.channel.cloudProvider?.status;
                        if (result.comfyuiReady || status === "2" || status === "6" || status === "7") {
                            return;
                        }
                        if (status === "1" || isLightccTransitionalStatus(status)) {
                            scheduleReadinessPoll(appId, attempt + 1);
                        }
                    } catch {
                        scheduleReadinessPoll(appId, attempt + 1);
                    }
                }, 5000);
                activeReadyWatchers.set(appId, timer);
            };

            return {
                apiKey: "",
                balance: null,
                applications: [],
                loading: false,
                busyAppIds: {},
                lastError: null,
                lastSyncedAt: null,
                rechargeModalOpen: false,
                blockedSubmission: null,

                setRechargeModalOpen: (open) => set({ rechargeModalOpen: open }),

                notifyBlockedSubmission: (error) =>
                    set({
                        blockedSubmission: {
                            appId: error.appId,
                            channelId: error.channelId,
                            instanceStatus: error.instanceStatus,
                            canStart: error.canStart,
                            message: error.message,
                            timestamp: Date.now(),
                        },
                    }),

                clearBlockedSubmission: () => set({ blockedSubmission: null }),

                verifyAndSaveApiKey: async (rawKey) => {
                    const key = rawKey.trim();
                    if (!key) throw new Error("请输入 LightCC API 密钥");
                    set({ loading: true, lastError: null });
                    try {
                        const [balance, applications] = await Promise.all([
                            fetchLightccBalance(key),
                            fetchLightccApplications(key),
                        ]);
                        set({
                            apiKey: key,
                            balance,
                            applications,
                            loading: false,
                            lastError: null,
                            lastSyncedAt: Date.now(),
                        });
                        syncManagedChannelsFromApplications(applications);
                    } catch (error) {
                        const msg = error instanceof Error ? error.message : "验证 LightCC API 密钥失败";
                        set({ loading: false, lastError: msg });
                        throw error;
                    }
                },

                clearApiKey: () => {
                    for (const appId of Array.from(activeReadyWatchers.keys())) {
                        stopReadyWatcher(appId);
                    }
                    // 仅清理凭据与账户缓存，绝不删除本地已绑定的 Managed Channel 及用户自定义工作流
                    set({
                        apiKey: "",
                        balance: null,
                        applications: [],
                        loading: false,
                        busyAppIds: {},
                        lastError: null,
                        lastSyncedAt: null,
                    });
                },

                refreshBalance: async () => {
                    const key = get().apiKey.trim();
                    if (!key) return null;
                    const balance = await fetchLightccBalance(key);
                    set({ balance, lastError: null, lastSyncedAt: Date.now() });
                    return balance;
                },

                refreshApplications: async () => {
                    const key = get().apiKey.trim();
                    if (!key) return [];
                    const apps = await fetchLightccApplications(key);
                    const enriched = await Promise.all(
                        apps.map(async (app) => {
                            if (app.aStatus !== "1") return { ...app, timedStopAt: null };
                            try {
                                const [details, timedStopAt] = await Promise.all([
                                    fetchLightccApplicationDetails(key, app.aId).catch(() => app),
                                    viewLightccTimedStop(key, app.aId).catch(() => null),
                                ]);
                                const appLink = await resolveLightccAppUrl(key, app.aId, details.appLink);
                                return {
                                    ...app,
                                    ...details,
                                    appLink: appLink || details.appLink || null,
                                    timedStopAt,
                                };
                            } catch {
                                return app;
                            }
                        }),
                    );
                    set({ applications: enriched, lastError: null, lastSyncedAt: Date.now() });
                    syncManagedChannelsFromApplications(enriched);
                    return enriched;
                },

                refreshAll: async () => {
                    const key = get().apiKey.trim();
                    if (!key) return;
                    set({ loading: true, lastError: null });
                    try {
                        await Promise.all([get().refreshBalance(), get().refreshApplications()]);
                        set({ loading: false });
                    } catch (error) {
                        const msg = error instanceof Error ? error.message : "同步 LightCC 数据失败";
                        set({ loading: false, lastError: msg });
                        throw error;
                    }
                },

                probeAndSyncInstance: async (appId, options) => {
                    const key = get().apiKey.trim();
                    if (!key) throw new Error("请先配置 LightCC API 密钥");

                    const details = await fetchLightccApplicationDetails(key, appId);
                    const [appUrl, timedStopAt] = await Promise.all([
                        details.aStatus === "1" ? resolveLightccAppUrl(key, appId, details.appLink) : Promise.resolve(""),
                        details.aStatus === "1" ? viewLightccTimedStop(key, appId).catch(() => null) : Promise.resolve(null),
                    ]);

                    let comfyuiReady = false;
                    if (details.aStatus === "1" && appUrl) {
                        const [platformRunning, comfyProbe] = await Promise.all([
                            checkLightccApplicationStatus(key, appUrl),
                            checkComfyuiConnection(appUrl),
                        ]);
                        comfyuiReady = comfyProbe.ok || (platformRunning && comfyProbe.ok);
                    }

                    const enriched: LightccApplication = {
                        ...details,
                        appLink: appUrl || details.appLink || null,
                        timedStopAt,
                    };

                    set((state) => {
                        const exists = state.applications.some((item) => item.aId === appId);
                        return {
                            applications: exists
                                ? state.applications.map((item) => (item.aId === appId ? enriched : item))
                                : [enriched, ...state.applications],
                            lastSyncedAt: Date.now(),
                        };
                    });

                    const channel = upsertLightccManagedChannel(enriched, {
                        appUrl,
                        timedStopAt,
                        comfyuiReady,
                        setAsDefault: options?.setAsDefault,
                    });

                    return { channel, comfyuiReady };
                },

                bindInstance: async (app, options) => {
                    setAppBusy(app.aId, true);
                    try {
                        const result = await get().probeAndSyncInstance(app.aId, options);
                        if (result.channel.cloudProvider?.status === "1" && !result.comfyuiReady) {
                            scheduleReadinessPoll(app.aId, 0);
                        }
                        return result;
                    } finally {
                        setAppBusy(app.aId, false);
                    }
                },

                startInstance: async (appId, autoStopHours) => {
                    const key = get().apiKey.trim();
                    if (!key) throw new Error("请先配置 LightCC API 密钥");
                    setAppBusy(appId, true);
                    try {
                        await startLightccApplication(key, appId);
                        let timedStopAt: string | null = null;
                        if (autoStopHours && autoStopHours > 0) {
                            timedStopAt = formatLightccDateTime(new Date(Date.now() + autoStopHours * 3600 * 1000));
                            await setLightccTimedStop(key, appId, timedStopAt).catch(() => {
                                timedStopAt = null;
                            });
                        }
                        set((state) => ({
                            applications: state.applications.map((item) =>
                                item.aId === appId ? { ...item, aStatus: "3", timedStopAt } : item,
                            ),
                        }));
                        const existingApp = get().applications.find((item) => item.aId === appId);
                        if (existingApp) {
                            upsertLightccManagedChannel(
                                { ...existingApp, aStatus: "3", timedStopAt },
                                { timedStopAt, comfyuiReady: false },
                            );
                        }
                        scheduleReadinessPoll(appId, 0);
                    } finally {
                        setAppBusy(appId, false);
                    }
                },

                stopInstance: async (appId) => {
                    const key = get().apiKey.trim();
                    if (!key) throw new Error("请先配置 LightCC API 密钥");
                    stopReadyWatcher(appId);
                    setAppBusy(appId, true);
                    try {
                        await stopLightccApplication(key, appId);
                        set((state) => ({
                            applications: state.applications.map((item) =>
                                item.aId === appId ? { ...item, aStatus: "2", timedStopAt: null } : item,
                            ),
                        }));
                        const existingApp = get().applications.find((item) => item.aId === appId);
                        if (existingApp) {
                            syncManagedChannelsFromApplications(get().applications);
                        }
                    } finally {
                        setAppBusy(appId, false);
                    }
                },

                destroyInstance: async (appId) => {
                    const key = get().apiKey.trim();
                    if (!key) throw new Error("请先配置 LightCC API 密钥");
                    stopReadyWatcher(appId);
                    setAppBusy(appId, true);
                    try {
                        await destroyLightccApplication(key, appId);
                        set((state) => ({
                            applications: state.applications.filter((item) => item.aId !== appId),
                        }));
                        syncManagedChannelsFromApplications(get().applications);
                    } finally {
                        setAppBusy(appId, false);
                    }
                },

                scheduleTimedStop: async (appId, hoursFromNow) => {
                    const key = get().apiKey.trim();
                    if (!key) throw new Error("请先配置 LightCC API 密钥");
                    const stopTime = formatLightccDateTime(new Date(Date.now() + hoursFromNow * 3600 * 1000));
                    setAppBusy(appId, true);
                    try {
                        await setLightccTimedStop(key, appId, stopTime);
                        set((state) => ({
                            applications: state.applications.map((item) =>
                                item.aId === appId ? { ...item, timedStopAt: stopTime } : item,
                            ),
                        }));
                        syncManagedChannelsFromApplications(get().applications);
                        return stopTime;
                    } finally {
                        setAppBusy(appId, false);
                    }
                },

                clearTimedStop: async (appId) => {
                    const key = get().apiKey.trim();
                    if (!key) throw new Error("请先配置 LightCC API 密钥");
                    setAppBusy(appId, true);
                    try {
                        await cancelLightccTimedStop(key, appId);
                        set((state) => ({
                            applications: state.applications.map((item) =>
                                item.aId === appId ? { ...item, timedStopAt: null } : item,
                            ),
                        }));
                        syncManagedChannelsFromApplications(get().applications);
                    } finally {
                        setAppBusy(appId, false);
                    }
                },

                createAndBindInstance: async (params, autoStopHours) => {
                    const key = get().apiKey.trim();
                    if (!key) throw new Error("请先配置 LightCC API 密钥");
                    const appId = await createLightccApplication(key, params);
                    let timedStopAt: string | null = null;
                    if (autoStopHours && autoStopHours > 0) {
                        timedStopAt = formatLightccDateTime(new Date(Date.now() + autoStopHours * 3600 * 1000));
                        await setLightccTimedStop(key, appId, timedStopAt).catch(() => {
                            timedStopAt = null;
                        });
                    }
                    try {
                        await get().probeAndSyncInstance(appId, { setAsDefault: true });
                    } catch {
                        // 刚创建时详情可能尚未落库，先用占位信息创建受管渠道并后台轮询
                        upsertLightccManagedChannel(
                            {
                                aId: appId,
                                aApplicationName: null,
                                aStatus: "0",
                                aImageId: params.imageId,
                                gpuModel: params.gpuModel,
                                aGpuNumbers: params.numberOfGPUs,
                                aBillingMode: params.billingMethod,
                                timedStopAt,
                            },
                            { timedStopAt, comfyuiReady: false, setAsDefault: true },
                        );
                    }
                    scheduleReadinessPoll(appId, 0);
                    return appId;
                },
            };
        },
        {
            name: LIGHTCC_STORE_KEY,
            storage: createJSONStorage(() => localForageStorage),
            partialize: (state) => ({
                apiKey: state.apiKey,
                balance: state.balance,
                applications: state.applications,
                lastSyncedAt: state.lastSyncedAt,
            }),
        },
    ),
);
