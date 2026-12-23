import { beforeEach, describe, expect, it } from "vitest";

import { useConfigStore, createModelChannel, encodeChannelModel } from "../use-config-store";
import { useTaskStore } from "../canvas/use-task-store";
import {
    assertLightccChannelReady,
    LightccChannelUnavailableError,
    syncManagedChannelsFromApplications,
    upsertLightccManagedChannel,
    useLightccStore,
} from "../use-lightcc-store";

describe("useLightccStore & Managed Channel binding", () => {
    beforeEach(() => {
        useLightccStore.setState({
            apiKey: "",
            balance: null,
            applications: [],
            loading: false,
            busyAppIds: {},
            lastError: null,
            lastSyncedAt: null,
            rechargeModalOpen: false,
        });
        const builtin = createModelChannel({ id: "builtin", name: "本地 ComfyUI", baseUrl: "http://127.0.0.1:8188" });
        useConfigStore.setState((state) => ({
            ...state,
            config: {
                ...state.config,
                channels: [builtin],
                channelId: builtin.id,
            },
        }));
    });

    it("binds a LightCC instance 1:1 as a Managed Channel and preserves custom workflows on re-sync", () => {
        const ch1 = upsertLightccManagedChannel(
            {
                aId: "app-1001",
                aApplicationName: "ComfyUI 5090",
                aStatus: "1",
                gpuModel: "5090",
                aGpuNumbers: 1,
                aImageId: 75064,
                appLink: "https://node1.lightcc.cloud",
            },
            { comfyuiReady: true },
        );

        expect(ch1.cloudProvider?.provider).toBe("lightcc");
        expect(ch1.cloudProvider?.appId).toBe("app-1001");
        expect(ch1.baseUrl).toBe("https://node1.lightcc.cloud");

        // 模拟用户添加自定义工作流
        const customWorkflow = { name: "我的定制流", json: { "1": { class_type: "Test" } }, createdAt: 123 };
        useConfigStore.setState((state) => ({
            ...state,
            config: {
                ...state.config,
                channels: state.config.channels.map((c) =>
                    c.id === ch1.id ? { ...c, comfyuiT2iWorkflow: customWorkflow } : c,
                ),
            },
        }));

        // 实例重启后域名变更，再次同步应幂等更新 baseUrl 且保留自定义工作流
        const ch2 = upsertLightccManagedChannel(
            {
                aId: "app-1001",
                aApplicationName: "ComfyUI 5090",
                aStatus: "1",
                gpuModel: "5090",
                aGpuNumbers: 1,
                appLink: "https://node2.lightcc.cloud",
            },
            { comfyuiReady: true },
        );

        expect(ch2.id).toBe(ch1.id);
        expect(ch2.baseUrl).toBe("https://node2.lightcc.cloud");
        expect(ch2.comfyuiT2iWorkflow).toEqual(customWorkflow);
        expect(useConfigStore.getState().config.channels).toHaveLength(2);
    });

    it("preserves Managed Channels when clearing API key", () => {
        useLightccStore.setState({ apiKey: "secret-key", balance: { balance: 10, voucher: 0, hashrateBalance: 0 } });
        upsertLightccManagedChannel({
            aId: "app-2002",
            aApplicationName: null,
            aStatus: "1",
            gpuModel: "4090",
            appLink: "https://node-a.lightcc.cloud",
        });

        useLightccStore.getState().clearApiKey();

        expect(useLightccStore.getState().apiKey).toBe("");
        expect(useLightccStore.getState().balance).toBeNull();
        expect(useConfigStore.getState().config.channels.some((c) => c.cloudProvider?.appId === "app-2002")).toBe(true);
    });

    it("removes Managed Channel, falls back default channel/models, and cancels unsettled tasks when remote instance is missing or status 6", () => {
        const ch = upsertLightccManagedChannel(
            {
                aId: "app-3003",
                aApplicationName: "云端 4090",
                aStatus: "1",
                gpuModel: "4090",
                appLink: "https://node-b.lightcc.cloud",
            },
            { setAsDefault: true },
        );

        useConfigStore.setState((state) => ({
            ...state,
            config: {
                ...state.config,
                model: encodeChannelModel(ch.id, "Z-Image-Turbo"),
                imageModel: encodeChannelModel(ch.id, "Z-Image-Turbo"),
            },
        }));

        useTaskStore.getState().enqueueTaskRecord({
            taskId: "task-lightcc-dead",
            nodeId: "node-dead",
            channelId: ch.id,
            channelName: ch.name,
            hostUrl: "https://node-b.lightcc.cloud",
            snapshot: { jobId: "task-lightcc-dead", phase: "queued", queuePosition: 1 },
        });

        const removed = syncManagedChannelsFromApplications([]);
        expect(removed.map((item) => item.id)).toEqual([ch.id]);
        expect(useConfigStore.getState().config.channels.some((c) => c.id === ch.id)).toBe(false);
        expect(useConfigStore.getState().config.channelId).toBe("builtin");
        expect(useConfigStore.getState().config.baseUrl).toBe("http://127.0.0.1:8188");
        expect(useConfigStore.getState().config.model?.startsWith("builtin::")).toBe(true);
        expect(useTaskStore.getState().getTaskSnapshot("task-lightcc-dead")?.phase).toBe("cancelled");

        // status "6" 也应同步移除，且如果删空则自动兜底补回 builtin 渠道
        const onlyChannel = upsertLightccManagedChannel({
            aId: "app-only",
            aApplicationName: "唯一云端卡",
            aStatus: "1",
            gpuModel: "5090",
            appLink: "https://only.lightcc.cloud",
        });
        useConfigStore.setState((state) => ({
            ...state,
            config: { ...state.config, channels: [onlyChannel], channelId: onlyChannel.id },
        }));

        const removedStatus6 = syncManagedChannelsFromApplications([
            { aId: "app-only", aApplicationName: "唯一云端卡", aStatus: "6" },
        ]);
        expect(removedStatus6.map((item) => item.id)).toEqual([onlyChannel.id]);
        expect(useConfigStore.getState().config.channels).toHaveLength(1);
        expect(useConfigStore.getState().config.channels[0].id).toBe("builtin");
    });

    it("fails loudly when submitting to a stopped, starting, or destroyed LightCC Managed Channel", () => {
        const stoppedChannel = upsertLightccManagedChannel({
            aId: "app-stop",
            aApplicationName: "我的机器",
            aStatus: "2",
            gpuModel: "4090",
            appLink: "https://stopped.lightcc.cloud",
        });

        expect(() => assertLightccChannelReady(stoppedChannel)).toThrow(LightccChannelUnavailableError);
        try {
            assertLightccChannelReady(stoppedChannel);
        } catch (err) {
            expect(err).toBeInstanceOf(LightccChannelUnavailableError);
            expect((err as LightccChannelUnavailableError).canStart).toBe(true);
            expect((err as LightccChannelUnavailableError).instanceStatus).toBe("2");
        }

        const startingChannel = upsertLightccManagedChannel({
            aId: "app-start",
            aApplicationName: null,
            aStatus: "3",
            gpuModel: "4090",
        });
        expect(() => assertLightccChannelReady(startingChannel)).toThrow(/启动中/);

        const destroyedChannel = upsertLightccManagedChannel({
            aId: "app-gone",
            aApplicationName: null,
            aStatus: "6",
            gpuModel: "4090",
        });
        expect(() => assertLightccChannelReady(destroyedChannel)).toThrow(/销毁/);

        const runningChannel = upsertLightccManagedChannel({
            aId: "app-ok",
            aApplicationName: null,
            aStatus: "1",
            gpuModel: "5090",
            appLink: "https://ok.lightcc.cloud",
        });
        expect(() => assertLightccChannelReady(runningChannel)).not.toThrow();
    });
});
