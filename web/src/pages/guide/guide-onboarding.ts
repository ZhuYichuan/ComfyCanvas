import {
    createCloudModelChannel,
    encodeChannelModel,
    useConfigStore,
    type ModelChannel,
} from "@/stores/use-config-store";

export type GuideMode = "cloud" | "local";
export type CloudProviderId = "lightcc" | "autodl";

export const GUIDE_MODE_STORAGE_KEY = "infinite-canvas:guide_onboarding_mode";
export const AUTODL_IMAGE_URL = "https://www.autodl.art/app/market/305?v=932";
export const AUTODL_CHANNEL_ID = "autodl";

export function readSavedGuideMode(): GuideMode | null {
    try {
        const value = window.localStorage.getItem(GUIDE_MODE_STORAGE_KEY);
        if (value === "cloud" || value === "local") return value;
        return null;
    } catch {
        return null;
    }
}

export function saveGuideMode(mode: GuideMode): void {
    try {
        window.localStorage.setItem(GUIDE_MODE_STORAGE_KEY, mode);
    } catch {
        // ignore storage errors in restricted environments
    }
}

export function isLocalhostUrl(url?: string | null): boolean {
    const trimmed = (url || "").trim();
    if (!trimmed) return true;
    return /^https?:\/\/(127\.0\.0\.1|localhost|0\.0\.0\.0)(:\d+)?(\/|$)/i.test(trimmed);
}

function isAutoDlChannel(channel: Partial<ModelChannel>): boolean {
    const url = channel.comfyuiProxyUrl || channel.baseUrl || "";
    return (
        channel.id === AUTODL_CHANNEL_ID ||
        /autodl/i.test(channel.name || "") ||
        /autodl|seetacloud/i.test(url)
    );
}

export function resolveInitialGuideState(params: {
    savedMode: GuideMode | null;
    hasLightccKey: boolean;
    channels: ModelChannel[];
}): { mode: GuideMode; shouldShowOnboarding: boolean; defaultCloudProvider: CloudProviderId } {
    const { savedMode, hasLightccKey, channels } = params;
    const hasLightccChannel = channels.some((c) => c.cloudProvider?.provider === "lightcc");
    const hasAutoDl = channels.some((c) => isAutoDlChannel(c));

    if (savedMode === "cloud" || savedMode === "local") {
        const defaultCloudProvider: CloudProviderId =
            hasAutoDl && !hasLightccKey && !hasLightccChannel ? "autodl" : "lightcc";
        return {
            mode: savedMode,
            shouldShowOnboarding: false,
            defaultCloudProvider,
        };
    }

    if (hasLightccKey || hasLightccChannel) {
        return {
            mode: "cloud",
            shouldShowOnboarding: false,
            defaultCloudProvider: "lightcc",
        };
    }

    if (hasAutoDl) {
        return {
            mode: "cloud",
            shouldShowOnboarding: false,
            defaultCloudProvider: "autodl",
        };
    }

    const hasCustomRemoteHost = channels.some((c) => {
        const url = (c.comfyuiProxyUrl || c.baseUrl || "").trim();
        return Boolean(url) && !isLocalhostUrl(url);
    });

    if (hasCustomRemoteHost) {
        return {
            mode: "local",
            shouldShowOnboarding: false,
            defaultCloudProvider: "lightcc",
        };
    }

    return {
        mode: "cloud",
        shouldShowOnboarding: true,
        defaultCloudProvider: "lightcc",
    };
}

export function normalizeComfyChannelUrl(raw: string): string {
    const normalized = raw.trim().replace(/\/+$/, "");
    if (!normalized || !/^https?:\/\/.+/i.test(normalized)) {
        throw new Error("请输入有效的 http:// 或 https:// 地址");
    }
    return normalized;
}

export function upsertAutoDlChannel(rawUrl: string): ModelChannel {
    const normalizedUrl = normalizeComfyChannelUrl(rawUrl);
    const store = useConfigStore.getState();
    const { config } = store;
    const channels = config.channels || [];

    const existing = channels.find(
        (c) => c.id === AUTODL_CHANNEL_ID || /autodl/i.test(c.name || ""),
    );

    const target: ModelChannel = existing
        ? {
              ...existing,
              baseUrl: normalizedUrl,
              comfyuiProxyUrl: normalizedUrl,
          }
        : createCloudModelChannel({
              id: AUTODL_CHANNEL_ID,
              name: "AutoDL 云端 ComfyUI",
              baseUrl: normalizedUrl,
              comfyuiProxyUrl: normalizedUrl,
          });

    const reordered = [target, ...channels.filter((c) => c.id !== target.id)];
    const t2i = target.models.find((m) => m.name === "ComfyUI T2I" || m.capability === "image");
    const video = target.models.find((m) => m.name === "ComfyUI Video" || m.capability === "video");
    const text = target.models.find((m) => m.name === "ComfyUI LLM" || m.capability === "text");

    store.setConfig({
        ...config,
        channels: reordered,
        channelId: target.id,
        baseUrl: normalizedUrl,
        ...(t2i
            ? {
                  model: encodeChannelModel(target.id, t2i.name),
                  imageModel: encodeChannelModel(target.id, t2i.name),
              }
            : {}),
        ...(video ? { videoModel: encodeChannelModel(target.id, video.name) } : {}),
        ...(text ? { textModel: encodeChannelModel(target.id, text.name) } : {}),
    });

    return target;
}
