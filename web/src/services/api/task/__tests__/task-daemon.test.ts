import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { TaskDaemon } from "../daemon";
import { useTaskStore } from "@/stores/canvas/use-task-store";
import { taskEngine } from "../engine";
import { useConfigStore, type ModelChannel } from "@/stores/use-config-store";
import { registerTaskDriver, resetTaskDrivers } from "../registry";
import type { TaskLifecycleDriver, TaskSnapshot } from "../types";
import {
    resetCrossTabCoordinator,
    setCrossTabCoordinator,
    type CrossTabCoordinator,
} from "../cross-tab";

describe("TaskDaemon & CrossTabCoordinator", () => {
    let daemon: TaskDaemon;
    const defaultChannel: ModelChannel = {
        id: "c-default",
        name: "Default",
        baseUrl: "http://127.0.0.1:8188",
        apiKey: "",
        apiFormat: "comfyui",
        models: [],
    };

    beforeEach(() => {
        resetTaskDrivers();
        resetCrossTabCoordinator();
        useTaskStore.setState({
            activeTasks: {},
            nodeTaskMap: {},
            nodeTaskIds: {},
            taskRecords: {},
            hostQueues: {},
            hydrated: true,
        });
        useConfigStore.setState({
            config: {
                ...useConfigStore.getState().config,
                channels: [defaultChannel],
                channelId: "c-default",
            },
        });
        daemon = new TaskDaemon();
    });

    afterEach(() => {
        daemon.stop();
        resetCrossTabCoordinator();
        resetTaskDrivers();
        vi.restoreAllMocks();
    });

    it("starts and stops the daemon correctly", () => {
        expect(daemon.isActive()).toBe(false);
        daemon.start();
        expect(daemon.isActive()).toBe(true);
        daemon.stop();
        expect(daemon.isActive()).toBe(false);
    });

    it("recovers running task via dispatchedBaseUrl + remoteJobId first, then drains queued tasks FIFO", async () => {
        const callOrder: string[] = [];
        const driver: TaskLifecycleDriver = {
            protocol: "comfyui",
            queryStatus: vi.fn(async (remoteId) => {
                callOrder.push(`query:${remoteId}`);
                return {
                    jobId: remoteId,
                    remoteJobId: remoteId,
                    phase: "success",
                    artifacts: [{ type: "text", text: "done-in-flight" }],
                };
            }),
            submitTask: vi.fn(async (_p, params) => {
                callOrder.push(`submit:${params.prompt}`);
                return {
                    jobId: `remote-${params.prompt}`,
                    initialSnapshot: { jobId: `remote-${params.prompt}`, phase: "pending" },
                };
            }),
            poll: vi.fn(async (remoteId) => {
                callOrder.push(`poll:${remoteId}`);
                return {
                    jobId: remoteId,
                    remoteJobId: remoteId,
                    phase: "success",
                    artifacts: [{ type: "text", text: remoteId }],
                };
            }),
            checkHealth: vi.fn(async () => true),
        };
        registerTaskDriver("comfyui", driver);

        // 1 in-flight task with dispatchedBaseUrl & remoteJobId
        useTaskStore.getState().enqueueTaskRecord({
            taskId: "local-run-1",
            remoteJobId: "remote-run-1",
            nodeId: "node-1",
            channelId: "c-default",
            hostUrl: "http://127.0.0.1:8188",
            dispatchedBaseUrl: "http://127.0.0.1:8188",
            createdAt: 1000,
            snapshot: { jobId: "local-run-1", remoteJobId: "remote-run-1", phase: "running", progressPct: 30 },
        });
        // 1 queued task waiting behind it
        useTaskStore.getState().enqueueTaskRecord({
            taskId: "local-q-2",
            nodeId: "node-2",
            channelId: "c-default",
            hostUrl: "http://127.0.0.1:8188",
            createdAt: 2000,
            payload: {
                profileId: "image-z-turbo",
                mode: "image",
                params: { prompt: "next-queued" },
            },
            snapshot: { jobId: "local-q-2", phase: "queued" },
        });

        await daemon.coldStart();

        expect(callOrder[0]).toBe("query:remote-run-1");
        expect(callOrder).toContain("submit:next-queued");
        expect(useTaskStore.getState().getTaskRecord("local-run-1")?.snapshot.phase).toBe("success");
        expect(useTaskStore.getState().getTaskRecord("local-q-2")?.snapshot.phase).toBe("success");
    });

    it("handles lost or failed tasks during recovery without throwing", async () => {
        const driver: TaskLifecycleDriver = {
            protocol: "comfyui",
            queryStatus: vi.fn(async (jobId) => ({
                jobId,
                phase: "lost",
            })),
            poll: vi.fn(async (jobId) => ({ jobId, phase: "lost" })),
        };
        registerTaskDriver("comfyui", driver);

        useTaskStore.getState().enqueueTaskRecord({
            taskId: "job-lost-1",
            remoteJobId: "remote-lost-1",
            nodeId: "node-lost-1",
            channelId: "c-default",
            hostUrl: "http://127.0.0.1:8188",
            dispatchedBaseUrl: "http://127.0.0.1:8188",
            createdAt: 1000,
            snapshot: { jobId: "job-lost-1", remoteJobId: "remote-lost-1", phase: "pending" },
        });

        await daemon.coldStart();

        const rec = useTaskStore.getState().getTaskRecord("job-lost-1");
        expect(rec?.snapshot.phase).toBe("lost");
        expect(rec?.snapshot.error).toContain("丢失");
    });

    it("auto-resumes network-paused host when checkHealth returns true, while preserving manual pauses", async () => {
        const driver: TaskLifecycleDriver = {
            protocol: "comfyui",
            checkHealth: vi.fn(async () => true),
            submitTask: vi.fn(async (_p, params) => ({
                jobId: `remote-${params.prompt}`,
                initialSnapshot: { jobId: `remote-${params.prompt}`, phase: "pending" },
            })),
            queryStatus: vi.fn(async (jobId) => ({ jobId, phase: "success" })),
            poll: vi.fn(async (jobId) => ({
                jobId,
                phase: "success",
                artifacts: [{ type: "text", text: "ok" }],
            })),
        };
        registerTaskDriver("comfyui", driver);

        const manualHost = "http://192.168.1.99:8188";
        useConfigStore.setState({
            config: {
                ...useConfigStore.getState().config,
                channels: [
                    defaultChannel,
                    { ...defaultChannel, id: "c-manual", baseUrl: manualHost },
                ],
            },
        });

        useTaskStore.getState().setHostPaused("http://127.0.0.1:8188", true, "network", "离线");
        useTaskStore.getState().setHostPaused(manualHost, true, "manual", "手动暂停");

        useTaskStore.getState().enqueueTaskRecord({
            taskId: "q-net",
            nodeId: "n-net",
            channelId: "c-default",
            hostUrl: "http://127.0.0.1:8188",
            createdAt: 1000,
            payload: { profileId: "image-z-turbo", mode: "image", params: { prompt: "net-recovered" } },
            snapshot: { jobId: "q-net", phase: "queued" },
        });
        useTaskStore.getState().enqueueTaskRecord({
            taskId: "q-man",
            nodeId: "n-man",
            channelId: "c-manual",
            hostUrl: manualHost,
            createdAt: 1001,
            payload: { profileId: "image-z-turbo", mode: "image", params: { prompt: "stay-paused" } },
            snapshot: { jobId: "q-man", phase: "queued" },
        });

        await daemon.sweepAndPumpAllHosts();

        // Network-paused host unpaused and drained
        expect(useTaskStore.getState().hostQueues["http://127.0.0.1:8188"]).toBeUndefined();
        expect(useTaskStore.getState().getTaskRecord("q-net")?.snapshot.phase).toBe("success");

        // Manual-paused host remains paused and queued
        expect(useTaskStore.getState().hostQueues[manualHost]?.paused).toBe(true);
        expect(useTaskStore.getState().hostQueues[manualHost]?.pauseReason).toBe("manual");
        expect(useTaskStore.getState().getTaskRecord("q-man")?.snapshot.phase).toBe("queued");
    });

    it("enforces cross-tab exclusivity via CrossTabCoordinator host lock", async () => {
        const heldLocks = new Set<string>();
        const sharedCoord: CrossTabCoordinator = {
            withHostLock: async <T>(hostUrl: string, fn: () => Promise<T>) => {
                if (heldLocks.has(hostUrl)) {
                    return { acquired: false };
                }
                heldLocks.add(hostUrl);
                try {
                    const result = await fn();
                    return { acquired: true, result };
                } finally {
                    heldLocks.delete(hostUrl);
                }
            },
            broadcastStoreUpdate: vi.fn(),
            subscribeStoreUpdate: vi.fn(() => () => {}),
        };
        setCrossTabCoordinator(sharedCoord);

        const driver: TaskLifecycleDriver = {
            protocol: "comfyui",
            submitTask: vi.fn(async () => ({ jobId: "r-1", initialSnapshot: { jobId: "r-1", phase: "pending" } })),
            queryStatus: vi.fn(async (jobId) => ({ jobId, phase: "success" })),
            poll: vi.fn(async (jobId) => ({
                jobId,
                phase: "success",
                artifacts: [{ type: "text", text: "ok" }],
            })),
        };
        registerTaskDriver("comfyui", driver);

        useTaskStore.getState().enqueueTaskRecord({
            taskId: "q-lock-1",
            nodeId: "n-lock",
            channelId: "c-default",
            hostUrl: "http://127.0.0.1:8188",
            createdAt: 1000,
            payload: { profileId: "image-z-turbo", mode: "image", params: { prompt: "locked" } },
            snapshot: { jobId: "q-lock-1", phase: "queued" },
        });

        // Simulate another tab holding the lock for http://127.0.0.1:8188
        heldLocks.add("http://127.0.0.1:8188");
        await taskEngine.pumpHost("http://127.0.0.1:8188");
        expect(driver.submitTask).not.toHaveBeenCalled();
        expect(useTaskStore.getState().getTaskRecord("q-lock-1")?.snapshot.phase).toBe("queued");

        // Other tab releases the lock -> pump succeeds
        heldLocks.delete("http://127.0.0.1:8188");
        await taskEngine.pumpHost("http://127.0.0.1:8188");
        expect(driver.submitTask).toHaveBeenCalledTimes(1);
        expect(useTaskStore.getState().getTaskRecord("q-lock-1")?.snapshot.phase).toBe("success");
    });
});
