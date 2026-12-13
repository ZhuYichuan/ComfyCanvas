import { beforeEach, describe, expect, it } from "vitest";

import { createBuiltinModelChannel, createModelChannel, useConfigStore } from "@/stores/use-config-store";
import {
    AUTODL_CHANNEL_ID,
    normalizeComfyChannelUrl,
    resolveInitialGuideState,
    upsertAutoDlChannel,
} from "../guide-onboarding";

describe("guide onboarding state resolver & AutoDL upsert", () => {
    beforeEach(() => {
        const builtin = createBuiltinModelChannel();
        useConfigStore.setState((state) => ({
            ...state,
            config: {
                ...state.config,
                channels: [builtin],
                channelId: builtin.id,
                baseUrl: builtin.baseUrl,
            },
        }));
    });

    it("shows onboarding and defaults to cloud mode for zero-config first-time users", () => {
        const builtin = createBuiltinModelChannel();
        const state = resolveInitialGuideState({
            savedMode: null,
            hasLightccKey: false,
            channels: [builtin],
        });

        expect(state).toEqual({
            mode: "cloud",
            shouldShowOnboarding: true,
            defaultCloudProvider: "lightcc",
        });
    });

    it("respects saved local mode and skips onboarding", () => {
        const builtin = createBuiltinModelChannel();
        const state = resolveInitialGuideState({
            savedMode: "local",
            hasLightccKey: false,
            channels: [builtin],
        });

        expect(state.mode).toBe("local");
        expect(state.shouldShowOnboarding).toBe(false);
    });

    it("skips onboarding and lands on cloud LightCC when LightCC key or managed channel exists", () => {
        const state = resolveInitialGuideState({
            savedMode: null,
            hasLightccKey: true,
            channels: [createBuiltinModelChannel()],
        });

        expect(state).toEqual({
            mode: "cloud",
            shouldShowOnboarding: false,
            defaultCloudProvider: "lightcc",
        });
    });

    it("skips onboarding and lands on cloud AutoDL when an AutoDL channel exists", () => {
        const autodl = createModelChannel({
            id: AUTODL_CHANNEL_ID,
            name: "AutoDL 云端 ComfyUI",
            baseUrl: "https://u595231-xxxx.weste.seetacloud.com:8443",
        });

        const state = resolveInitialGuideState({
            savedMode: null,
            hasLightccKey: false,
            channels: [autodl],
        });

        expect(state).toEqual({
            mode: "cloud",
            shouldShowOnboarding: false,
            defaultCloudProvider: "autodl",
        });
    });

    it("skips onboarding and lands on local mode when a custom LAN ComfyUI host exists", () => {
        const lanChannel = createModelChannel({
            id: "lan-1",
            name: "工作室主机",
            baseUrl: "http://192.168.1.50:8188",
            comfyuiProxyUrl: "http://192.168.1.50:8188",
        });

        const state = resolveInitialGuideState({
            savedMode: null,
            hasLightccKey: false,
            channels: [lanChannel],
        });

        expect(state).toEqual({
            mode: "local",
            shouldShowOnboarding: false,
            defaultCloudProvider: "lightcc",
        });
    });

    it("validates and normalizes ComfyUI URLs", () => {
        expect(() => normalizeComfyChannelUrl("")).toThrow(/http/);
        expect(() => normalizeComfyChannelUrl("u595231.seetacloud.com:8443")).toThrow(/http/);
        expect(normalizeComfyChannelUrl("  https://u595231.seetacloud.com:8443///  ")).toBe(
            "https://u595231.seetacloud.com:8443",
        );
    });

    it("creates and idempotently updates the AutoDL channel as default while preserving custom workflows", () => {
        const created = upsertAutoDlChannel("https://u1.seetacloud.com:8443/");
        expect(created.id).toBe(AUTODL_CHANNEL_ID);
        expect(created.baseUrl).toBe("https://u1.seetacloud.com:8443");
        expect(useConfigStore.getState().config.channels[0].id).toBe(AUTODL_CHANNEL_ID);
        expect(useConfigStore.getState().config.channelId).toBe(AUTODL_CHANNEL_ID);
        expect(useConfigStore.getState().config.baseUrl).toBe("https://u1.seetacloud.com:8443");

        // 模拟用户在 AutoDL 渠道上自定义了工作流
        const customWorkflow = { name: "我的专属工作流", json: { "1": { class_type: "Custom" } }, createdAt: 999 };
        useConfigStore.setState((state) => ({
            ...state,
            config: {
                ...state.config,
                channels: state.config.channels.map((c) =>
                    c.id === AUTODL_CHANNEL_ID ? { ...c, comfyuiT2iWorkflow: customWorkflow } : c,
                ),
            },
        }));

        const updated = upsertAutoDlChannel("https://u2.seetacloud.com:8443");
        expect(updated.id).toBe(AUTODL_CHANNEL_ID);
        expect(updated.baseUrl).toBe("https://u2.seetacloud.com:8443");
        expect(updated.comfyuiT2iWorkflow).toEqual(customWorkflow);
        expect(useConfigStore.getState().config.channels.filter((c) => c.id === AUTODL_CHANNEL_ID)).toHaveLength(1);
    });
});
