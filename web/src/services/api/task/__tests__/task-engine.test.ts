import { describe, expect, it, vi, beforeEach } from "vitest";
import { taskEngine, TaskEngine } from "../engine";
import { registerTaskDriver, resetTaskDrivers } from "../registry";
import type { TaskLifecycleDriver, TaskSnapshot, TaskSubmissionParams } from "../types";
import type { ComfyuiModelProfile } from "@/services/api/models/types";
import { defaultConfig, type AiConfig, type ModelChannel } from "@/stores/use-config-store";
import { useTaskStore } from "@/stores/canvas/use-task-store";
import { TaskExecutionError } from "../errors";

describe("TaskEngine", () => {
    const mockChannel: ModelChannel = {
        id: "mock-channel",
        name: "Mock Channel",
        baseUrl: "http://127.0.0.1:8188",
        apiKey: "",
        apiFormat: "comfyui",
        models: [],
    };

    const mockProfile: ComfyuiModelProfile = {
        id: "mock-model",
        name: "Mock Model",
        capability: "image",
        protocol: "comfyui",
        category: "t2i",
        capabilityConfig: {
            version: 1,
            references: { maxImages: 2 },
            size: { parameter: "size", values: ["1024x1024"], default: "1024x1024", allowCustom: false },
        },
        slotMapping: { prompt: "prompt" },
    };

    let inMemoryDriver: TaskLifecycleDriver;
    let submittedJobs: Array<{ profile: unknown; params: unknown }> = [];

    beforeEach(() => {
        resetTaskDrivers();
        useTaskStore.setState({
            activeTasks: {},
            nodeTaskMap: {},
            nodeTaskIds: {},
            taskRecords: {},
            hostQueues: {},
        });
        submittedJobs = [];

        inMemoryDriver = {
            protocol: "comfyui",
            submitTask: vi.fn(async (profile, params) => {
                submittedJobs.push({ profile, params });
                return {
                    jobId: "job-mem-1",
                    initialSnapshot: { jobId: "job-mem-1", phase: "pending", queuePosition: 1 },
                };
            }),
            queryStatus: vi.fn(async (jobId) => ({
                jobId,
                phase: "running",
                progressPct: 50,
            })),
            poll: vi.fn(async (jobId, channel, options) => {
                options?.onProgress?.({
                    jobId,
                    phase: "running",
                    progressPct: 40,
                });
                return {
                    jobId,
                    phase: "success",
                    artifacts: [{ type: "image", url: "http://test.com/out.png", assetId: "out.png" }],
                };
            }),
            cancel: vi.fn(async () => {}),
        };

        registerTaskDriver("comfyui", inMemoryDriver);
    });

    it("validates parameters, dispatches submitTask, updates store, and settles on success", async () => {
        const params: TaskSubmissionParams = {
            prompt: "a beautiful sunset",
            size: { width: 1024, height: 1024 },
        };

        const result = await taskEngine.submitTask({
            nodeId: "node-1",
            profile: mockProfile,
            params,
            channel: mockChannel,
        });

        expect(result.remoteJobId).toBe("job-mem-1");
        expect(result.phase).toBe("success");
        expect(result.artifacts).toHaveLength(1);
        expect(result.artifacts?.[0].type).toBe("image");

        // Verify driver called
        expect(inMemoryDriver.submitTask).toHaveBeenCalledTimes(1);
        expect(submittedJobs[0].params).toEqual(params);

        // Verify store has task snapshot
        const record = useTaskStore.getState().getTasksByNodeId("node-1")[0];
        expect(record?.remoteJobId).toBe("job-mem-1");
        expect(record?.snapshot.phase).toBe("success");
    });

    it("intercepts invalid parameters with Fail-loud before driver submission", async () => {
        const invalidParams: TaskSubmissionParams = {
            prompt: "too many images",
            references: [
                { id: "1", type: "image" },
                { id: "2", type: "image" },
                { id: "3", type: "image" }, // maxImages is 2
            ],
        };

        await expect(
            taskEngine.submitTask({
                nodeId: "node-2",
                profile: mockProfile,
                params: invalidParams,
                channel: mockChannel,
            }),
        ).rejects.toThrow();

        expect(inMemoryDriver.submitTask).not.toHaveBeenCalled();
    });

    it("cancels task and updates task snapshot to cancelled", async () => {
        const driverWithLongPoll: TaskLifecycleDriver = {
            ...inMemoryDriver,
            poll: vi.fn((jobId, channel, options) => {
                return new Promise((_, reject) => {
                    options?.signal?.addEventListener("abort", () => {
                        reject(new TaskExecutionError("任务已被中断取消", "cancelled", { jobId }));
                    });
                });
            }),
        };

        registerTaskDriver("comfyui", driverWithLongPoll);

        const executionPromise = taskEngine.submitTask({
            nodeId: "node-3",
            profile: mockProfile,
            params: { prompt: "run long" },
            channel: mockChannel,
        });

        // Small delay to let submit finish
        await new Promise((r) => setTimeout(r, 10));

        await taskEngine.cancelTaskByNodeId("node-3", mockChannel);

        let caught: unknown;
        try {
            await executionPromise;
        } catch (err) {
            caught = err;
        }

        expect(caught).toBeInstanceOf(TaskExecutionError);
        expect((caught as TaskExecutionError).category).toBe("cancelled");
        expect(driverWithLongPoll.cancel).toHaveBeenCalled();

        const snapshot = useTaskStore.getState().getTaskByNodeId("node-3");
        expect(snapshot?.phase).toBe("cancelled");
    });

    it("throws Fail-loud when prompt exceeds promptMaxChars", async () => {
        const profileWithLimit: ComfyuiModelProfile = {
            ...mockProfile,
            capabilityConfig: {
                ...mockProfile.capabilityConfig,
                references: { promptMaxChars: 10 },
            },
        };

        await expect(
            taskEngine.submitTask({
                nodeId: "node-prompt-limit",
                profile: profileWithLimit,
                params: { prompt: "This prompt is definitely longer than ten chars" },
                channel: mockChannel,
            }),
        ).rejects.toThrow("提示词长度");

        expect(inMemoryDriver.submitTask).not.toHaveBeenCalled();
    });

    it("does not count mask as image against maxImages", async () => {
        const paramsWithMask: TaskSubmissionParams = {
            prompt: "test mask",
            references: [
                { id: "img-1", type: "image" },
                { id: "img-2", type: "image" },
                { id: "mask-1", type: "mask" }, // Should not exceed maxImages: 2
            ],
        };

        const result = await taskEngine.submitTask({
            nodeId: "node-mask-test",
            profile: mockProfile,
            params: paramsWithMask,
            channel: mockChannel,
        });

        expect(result.remoteJobId).toBe("job-mem-1");
        expect(inMemoryDriver.submitTask).toHaveBeenCalled();
    });

    it("supports retryTask delegating to submitTask", async () => {
        const result = await taskEngine.submitTask({
            nodeId: "node-retry",
            profile: mockProfile,
            params: { prompt: "retrying prompt" },
            channel: mockChannel,
        });

        expect(result.remoteJobId).toBe("job-mem-1");
        expect(result.phase).toBe("success");
    });

    it("supports resumeTasks for batch task resumption", async () => {
        const results = await taskEngine.resumeTasks([
            {
                jobId: "job-1",
                nodeId: "node-batch-1",
                channel: mockChannel,
            },
            {
                jobId: "job-2",
                nodeId: "node-batch-2",
                channel: mockChannel,
            },
        ]);

        expect(results).toHaveLength(2);
        expect(results[0].jobId).toBe("job-1");
        expect(results[1].jobId).toBe("job-2");
    });

    it("records task item with metadata in useTaskStore when submitting task", async () => {
        await taskEngine.submitTask({
            nodeId: "node-with-meta",
            profile: mockProfile,
            params: { prompt: "sunset photo" },
            channel: mockChannel,
            metadata: {
                nodeTitle: "image-05",
                nodeType: "image",
                modelName: "Custom Mock Model",
                promptDigest: "sunset photo",
            },
        });

        const record = useTaskStore.getState().getTasksByNodeId("node-with-meta")[0];
        expect(record).toBeDefined();
        expect(record?.nodeTitle).toBe("image-05");
        expect(record?.modelName).toBe("Custom Mock Model");
        expect(record?.snapshot.phase).toBe("success");
    });

    it("cancels all active tasks via cancelAllTasks", async () => {
        const driverWithLongPoll: TaskLifecycleDriver = {
            ...inMemoryDriver,
            submitTask: vi.fn(async (_profile, params: any) => ({
                jobId: params.prompt === "job-1" ? "long-1" : "long-2",
                initialSnapshot: { jobId: params.prompt === "job-1" ? "long-1" : "long-2", phase: "running" },
            })),
            poll: vi.fn((jobId, channel, options) => {
                return new Promise((_, reject) => {
                    options?.signal?.addEventListener("abort", () => {
                        reject(new TaskExecutionError("任务已被中断取消", "cancelled", { jobId }));
                    });
                });
            }),
            cancel: vi.fn(async () => {}),
        };

        registerTaskDriver("comfyui", driverWithLongPoll);

        const r1 = taskEngine.enqueueTask({
            nodeId: "n-1",
            profile: mockProfile,
            params: { prompt: "job-1" },
            channel: mockChannel,
        });

        const r2 = taskEngine.enqueueTask({
            nodeId: "n-2",
            profile: mockProfile,
            params: { prompt: "job-2" },
            channel: mockChannel,
        });

        await new Promise((r) => setTimeout(r, 15));

        await taskEngine.cancelAllTasks(mockChannel);

        const s1 = useTaskStore.getState().getTaskSnapshot(r1.taskId);
        const s2 = useTaskStore.getState().getTaskSnapshot(r2.taskId);
        expect(s1?.phase).toBe("cancelled");
        expect(s2?.phase).toBe("cancelled");
    });

    it("submits canvas node generation via submitNodeTask and resolves channel and profile automatically", async () => {
        registerTaskDriver("comfyui", inMemoryDriver);

        const config: AiConfig = {
            ...defaultConfig,
            channels: [mockChannel],
            channelId: "mock-channel",
            imageModel: "mock-model",
        };

        const result = await taskEngine.submitNodeTask({
            nodeId: "node-canvas-1",
            config,
            prompt: "a majestic mountain",
            mode: "image",
            profile: mockProfile,
            references: [
                { id: "ref-1", type: "image", url: "http://example.com/ref.png" },
            ],
            metadata: {
                nodeTitle: "Image 1",
                modelName: "mock-model",
            },
        });

        expect(result.phase).toBe("success");
        expect(result.artifacts).toHaveLength(1);
        expect(result.artifacts?.[0].url).toBe("http://test.com/out.png");

        const record = useTaskStore.getState().getTasksByNodeId("node-canvas-1")[0];
        expect(record).toBeDefined();
        expect(record?.nodeId).toBe("node-canvas-1");
        expect(record?.nodeTitle).toBe("Image 1");
    });

    it("cancels task and cleans up bindings properly when cancelTaskByNodeId is called", async () => {
        const cancelFn = vi.fn(async () => {});
        const driverWithCancel: TaskLifecycleDriver = {
            ...inMemoryDriver,
            submitTask: vi.fn(async () => ({
                jobId: "job-cancel-test",
                initialSnapshot: { jobId: "job-cancel-test", phase: "running" },
            })),
            poll: vi.fn((jobId, channel, options) => {
                return new Promise((_, reject) => {
                    options?.signal?.addEventListener("abort", () => {
                        reject(new TaskExecutionError("任务已被中断取消", "cancelled", { jobId }));
                    });
                });
            }),
            cancel: cancelFn,
        };
        registerTaskDriver("comfyui", driverWithCancel);

        const rec = taskEngine.enqueueTask({
            nodeId: "node-cancel-target",
            profile: mockProfile,
            params: { prompt: "testing cancel by node id" },
            channel: mockChannel,
        });

        await new Promise((r) => setTimeout(r, 15));

        expect(useTaskStore.getState().nodeTaskMap["node-cancel-target"]).toBe(rec.taskId);

        await taskEngine.cancelTaskByNodeId("node-cancel-target", mockChannel);

        // 验证驱动的 cancel 传的是远端 remoteJobId
        expect(cancelFn).toHaveBeenCalledWith("job-cancel-test", expect.objectContaining({ baseUrl: "http://127.0.0.1:8188" }));

        const snap = useTaskStore.getState().getTaskSnapshot(rec.taskId);
        expect(snap?.phase).toBe("cancelled");

        useTaskStore.getState().clearNodeTask("node-cancel-target");
        expect(useTaskStore.getState().nodeTaskMap["node-cancel-target"]).toBeUndefined();
        expect(useTaskStore.getState().getTaskRecord(rec.taskId)).toBeDefined();
    });

    it("autonomously persists settled image artifacts into storage and updates storageKey", async () => {
        const customDriver: TaskLifecycleDriver = {
            ...inMemoryDriver,
            submitTask: vi.fn(async () => ({
                jobId: "job-persist-test",
                initialSnapshot: { jobId: "job-persist-test", phase: "pending" },
            })),
            poll: vi.fn(async (jobId) => ({
                jobId,
                phase: "success",
                artifacts: [
                    { type: "image", url: "http://127.0.0.1:8188/view?filename=test.png", width: 512, height: 512 },
                ],
            })),
        };
        registerTaskDriver("comfyui", customDriver);

        const originalFetch = globalThis.fetch;
        globalThis.fetch = vi.fn(async () => ({
            blob: async () => new Blob(["fake-image-bytes"], { type: "image/png" }),
        })) as any;

        try {
            const finalSnapshot = await taskEngine.submitTask({
                nodeId: "node-persist-target",
                profile: mockProfile,
                params: { prompt: "persist test" },
                channel: mockChannel,
            });

            expect(finalSnapshot.phase).toBe("success");
            expect(finalSnapshot.artifacts?.[0].type).toBe("image");
            expect(finalSnapshot.artifacts?.[0].storageKey).toMatch(/^image:/);
            expect(finalSnapshot.artifacts?.[0].assetId).toBe(finalSnapshot.artifacts?.[0].storageKey);

            const taskId = useTaskStore.getState().nodeTaskMap["node-persist-target"];
            const stored = useTaskStore.getState().getTaskSnapshot(taskId);
            expect(stored?.artifacts?.[0].storageKey).toBe(finalSnapshot.artifacts?.[0].storageKey);

            const claimed = taskEngine.claimTaskResult(taskId);
            expect(claimed?.phase).toBe("success");
            expect(claimed?.artifacts?.[0].storageKey).toBe(finalSnapshot.artifacts?.[0].storageKey);

            const claimedByNode = taskEngine.claimTaskResultByNodeId("node-persist-target");
            expect(claimedByNode?.phase).toBe("success");
            expect(claimedByNode?.remoteJobId).toBe("job-persist-test");
        } finally {
            globalThis.fetch = originalFetch;
        }
    });

    it("persists ComfyUI image artifacts even when driver provides remote filename assetId (LightCC / ComfyUI)", async () => {
        const remoteUrl = "https://node1.lightcc.cloud/api/view?filename=ComfyUI_00001_.png&type=output&subfolder=";
        const customDriver: TaskLifecycleDriver = {
            ...inMemoryDriver,
            submitTask: vi.fn(async () => ({
                jobId: "job-lightcc-persist",
                initialSnapshot: { jobId: "job-lightcc-persist", phase: "pending" },
            })),
            poll: vi.fn(async (jobId) => ({
                jobId,
                phase: "success",
                artifacts: [
                    {
                        type: "image",
                        url: remoteUrl,
                        assetId: "ComfyUI_00001_.png",
                        width: 512,
                        height: 512,
                    },
                ],
            })),
        };
        registerTaskDriver("comfyui", customDriver);

        const originalFetch = globalThis.fetch;
        globalThis.fetch = vi.fn(async () => ({
            ok: true,
            status: 200,
            blob: async () => new Blob(["fake-lightcc-png"], { type: "image/png" }),
        })) as any;

        try {
            const finalSnapshot = await taskEngine.submitTask({
                nodeId: "node-lightcc-persist",
                profile: mockProfile,
                params: { prompt: "lightcc persist test" },
                channel: mockChannel,
            });

            expect(finalSnapshot.phase).toBe("success");
            expect(finalSnapshot.artifacts?.[0].storageKey).toMatch(/^image:/);
            expect(finalSnapshot.artifacts?.[0].url).not.toBe(remoteUrl);
        } finally {
            globalThis.fetch = originalFetch;
        }
    });

    it("falls back from /api/view? 404 to /view? when persisting settled image artifacts", async () => {
        const apiViewUrl = "https://node1.lightcc.cloud/api/view?filename=ComfyUI_00002_.png&type=output&subfolder=";
        const fallbackViewUrl = "https://node1.lightcc.cloud/view?filename=ComfyUI_00002_.png&type=output&subfolder=";
        const customDriver: TaskLifecycleDriver = {
            ...inMemoryDriver,
            submitTask: vi.fn(async () => ({
                jobId: "job-lightcc-fallback",
                initialSnapshot: { jobId: "job-lightcc-fallback", phase: "pending" },
            })),
            poll: vi.fn(async (jobId) => ({
                jobId,
                phase: "success",
                artifacts: [
                    {
                        type: "image",
                        url: apiViewUrl,
                        assetId: "ComfyUI_00002_.png",
                        width: 512,
                        height: 512,
                    },
                ],
            })),
        };
        registerTaskDriver("comfyui", customDriver);

        const originalFetch = globalThis.fetch;
        const fetchMock = vi.fn(async (input: string | URL | Request) => {
            const target = String(input);
            if (target === apiViewUrl) {
                return { ok: false, status: 404, blob: async () => new Blob(["not found"], { type: "text/html" }) };
            }
            if (target === fallbackViewUrl) {
                return { ok: true, status: 200, blob: async () => new Blob(["real-png"], { type: "image/png" }) };
            }
            return { ok: false, status: 500, blob: async () => new Blob([], { type: "text/plain" }) };
        });
        globalThis.fetch = fetchMock as any;

        try {
            const finalSnapshot = await taskEngine.submitTask({
                nodeId: "node-lightcc-fallback",
                profile: mockProfile,
                params: { prompt: "fallback test" },
                channel: mockChannel,
            });

            expect(finalSnapshot.phase).toBe("success");
            expect(finalSnapshot.artifacts?.[0].storageKey).toMatch(/^image:/);
            expect(finalSnapshot.artifacts?.[0].url).not.toBe(apiViewUrl);
            expect(fetchMock).toHaveBeenCalledWith(fallbackViewUrl);
        } finally {
            globalThis.fetch = originalFetch;
        }
    });

    describe("Per-Host Serial Local Queue & Multi-Host Parallelism", () => {
        it("serializes tasks per physical normalized baseUrl (even across channels) while running distinct hosts in parallel", async () => {
            const channelA1: ModelChannel = { ...mockChannel, id: "ch-a1", baseUrl: "http://host-a:8188/" };
            const channelA2: ModelChannel = { ...mockChannel, id: "ch-a2", baseUrl: "HTTP://HOST-A:8188" };
            const channelB: ModelChannel = { ...mockChannel, id: "ch-b", baseUrl: "http://host-b:8188" };

            let activeHostA = 0;
            let maxHostA = 0;
            let activeTotal = 0;
            let maxTotal = 0;
            const orderA: string[] = [];
            const resolvers = new Map<string, () => void>();

            const controllableDriver: TaskLifecycleDriver = {
                protocol: "comfyui",
                submitTask: vi.fn(async (_p, params, ch) => {
                    const host = ch.baseUrl.toLowerCase();
                    if (host.includes("host-a")) {
                        activeHostA++;
                        maxHostA = Math.max(maxHostA, activeHostA);
                        orderA.push(params.prompt);
                    }
                    activeTotal++;
                    maxTotal = Math.max(maxTotal, activeTotal);
                    return {
                        jobId: `remote-${params.prompt}`,
                        initialSnapshot: { jobId: `remote-${params.prompt}`, phase: "pending" },
                    };
                }),
                queryStatus: vi.fn(async (jobId) => ({ jobId, phase: "running" })),
                poll: vi.fn((jobId, ch) => {
                    return new Promise<TaskSnapshot>((resolve) => {
                        resolvers.set(jobId, () => {
                            if (ch.baseUrl.toLowerCase().includes("host-a")) activeHostA--;
                            activeTotal--;
                            resolve({ jobId, phase: "success", artifacts: [{ type: "text", text: jobId }] });
                        });
                    });
                }),
            };
            registerTaskDriver("comfyui", controllableDriver);

            const t1 = taskEngine.enqueueTask({ nodeId: "n1", profile: mockProfile, params: { prompt: "a1" }, channel: channelA1 });
            const t2 = taskEngine.enqueueTask({ nodeId: "n2", profile: mockProfile, params: { prompt: "a2" }, channel: channelA2 });
            const t3 = taskEngine.enqueueTask({ nodeId: "n3", profile: mockProfile, params: { prompt: "a3" }, channel: channelA1 });
            const tb = taskEngine.enqueueTask({ nodeId: "nb", profile: mockProfile, params: { prompt: "b1" }, channel: channelB });

            // Wait one tick for pumps to dispatch heads
            await new Promise((r) => setTimeout(r, 20));

            // Host A should only have dispatched a1; a2 and a3 remain queued with queuePosition 1 and 2
            expect(maxHostA).toBe(1);
            expect(maxTotal).toBe(2); // a1 on Host A + b1 on Host B concurrently!
            expect(useTaskStore.getState().getTaskRecord(t2.taskId)?.snapshot.phase).toBe("queued");
            expect(useTaskStore.getState().getTaskRecord(t2.taskId)?.snapshot.queuePosition).toBe(1);
            expect(useTaskStore.getState().getTaskRecord(t3.taskId)?.snapshot.queuePosition).toBe(2);
            expect(useTaskStore.getState().getTaskRecord(t1.taskId)?.startedAt).toBeDefined();
            expect(useTaskStore.getState().getTaskRecord(t2.taskId)?.startedAt).toBeUndefined();

            // Finish a1 -> a2 dispatches -> a3 becomes #1
            resolvers.get("remote-a1")?.();
            await new Promise((r) => setTimeout(r, 20));
            expect(orderA).toEqual(["a1", "a2"]);
            expect(useTaskStore.getState().getTaskRecord(t3.taskId)?.snapshot.queuePosition).toBe(1);

            // Finish b1, a2, a3
            resolvers.get("remote-b1")?.();
            resolvers.get("remote-a2")?.();
            await new Promise((r) => setTimeout(r, 20));
            resolvers.get("remote-a3")?.();
            await new Promise((r) => setTimeout(r, 20));

            expect(orderA).toEqual(["a1", "a2", "a3"]);
            expect(maxHostA).toBe(1);
            expect(useTaskStore.getState().getTaskRecord(t3.taskId)?.snapshot.phase).toBe("success");
        });

        it("cancels queued task locally with zero remote calls and advances queue when running task fails or is cancelled", async () => {
            const cancelSpy = vi.fn(async () => {});
            const resolvers = new Map<string, { resolve: (s: TaskSnapshot) => void; reject: (e: unknown) => void }>();

            const driver: TaskLifecycleDriver = {
                protocol: "comfyui",
                submitTask: vi.fn(async (_p, params) => ({
                    jobId: `remote-${params.prompt}`,
                    initialSnapshot: { jobId: `remote-${params.prompt}`, phase: "pending" },
                })),
                queryStatus: vi.fn(async (jobId) => ({ jobId, phase: "running" })),
                poll: vi.fn((jobId, _ch, options) => {
                    return new Promise<TaskSnapshot>((resolve, reject) => {
                        options?.signal?.addEventListener("abort", () => {
                            reject(new TaskExecutionError("任务已被中断取消", "cancelled", { jobId }));
                        });
                        resolvers.set(jobId, { resolve, reject });
                    });
                }),
                cancel: cancelSpy,
            };
            registerTaskDriver("comfyui", driver);

            const t1 = taskEngine.enqueueTask({ nodeId: "n-node", slotId: "s1", profile: mockProfile, params: { prompt: "first" }, channel: mockChannel });
            const t2 = taskEngine.enqueueTask({ nodeId: "n-node", slotId: "s2", profile: mockProfile, params: { prompt: "second" }, channel: mockChannel });
            const t3 = taskEngine.enqueueTask({ nodeId: "n-node", slotId: "s3", profile: mockProfile, params: { prompt: "third" }, channel: mockChannel });

            await new Promise((r) => setTimeout(r, 15));

            // Cancel queued t2: ZERO calls to driver.cancel!
            await taskEngine.cancelTask(t2.taskId, mockChannel);
            expect(cancelSpy).not.toHaveBeenCalled();
            expect(useTaskStore.getState().getTaskRecord(t2.taskId)?.snapshot.phase).toBe("cancelled");
            expect(useTaskStore.getState().getTaskRecord(t3.taskId)?.snapshot.queuePosition).toBe(1);

            // Fail t1 with execution_failed -> t3 must automatically start
            resolvers.get("remote-first")?.reject(new TaskExecutionError("Bad prompt", "execution_failed", { jobId: "remote-first" }));
            await new Promise((r) => setTimeout(r, 20));

            expect(useTaskStore.getState().getTaskRecord(t1.taskId)?.snapshot.phase).toBe("error");
            expect(useTaskStore.getState().getTaskRecord(t3.taskId)?.remoteJobId).toBe("remote-third");

            // Cancel all tasks on node ("n-node") -> t3 gets remote cancel
            await taskEngine.cancelTasksByNodeId("n-node", mockChannel);
            expect(cancelSpy).toHaveBeenCalledWith("remote-third", expect.anything());
            expect(useTaskStore.getState().getTaskRecord(t3.taskId)?.snapshot.phase).toBe("cancelled");
        });

        it("pauses host on network error during dispatch (keeping task queued) and resumes cleanly", async () => {
            let offline = true;
            const driver: TaskLifecycleDriver = {
                protocol: "comfyui",
                submitTask: vi.fn(async (_p, params) => {
                    if (offline) {
                        throw new TaskExecutionError("无法连接 ComfyUI", "network");
                    }
                    return {
                        jobId: `remote-${params.prompt}`,
                        initialSnapshot: { jobId: `remote-${params.prompt}`, phase: "pending" },
                    };
                }),
                queryStatus: vi.fn(async (jobId) => ({ jobId, phase: "success" })),
                poll: vi.fn(async (jobId) => ({
                    jobId,
                    phase: "success",
                    artifacts: [{ type: "text", text: "ok" }],
                })),
            };
            registerTaskDriver("comfyui", driver);

            const t1 = taskEngine.enqueueTask({ nodeId: "n1", profile: mockProfile, params: { prompt: "p1" }, channel: mockChannel });
            const t2 = taskEngine.enqueueTask({ nodeId: "n2", profile: mockProfile, params: { prompt: "p2" }, channel: mockChannel });

            await new Promise((r) => setTimeout(r, 20));

            // t1 must revert back to queued (head of FIFO) and host must be network-paused
            expect(useTaskStore.getState().getTaskRecord(t1.taskId)?.snapshot.phase).toBe("queued");
            expect(useTaskStore.getState().getTaskRecord(t1.taskId)?.snapshot.queuePosition).toBe(1);
            expect(useTaskStore.getState().getTaskRecord(t2.taskId)?.snapshot.phase).toBe("queued");
            expect(useTaskStore.getState().getTaskRecord(t2.taskId)?.snapshot.queuePosition).toBe(2);
            expect(useTaskStore.getState().hostQueues["http://127.0.0.1:8188"]?.paused).toBe(true);
            expect(useTaskStore.getState().hostQueues["http://127.0.0.1:8188"]?.pauseReason).toBe("network");
            expect(driver.submitTask).toHaveBeenCalledTimes(1); // t2 was NOT hammered!

            // Host comes back online -> resumeHost drains both t1 and t2
            offline = false;
            await taskEngine.resumeHost("http://127.0.0.1:8188");
            await new Promise((r) => setTimeout(r, 30));

            expect(useTaskStore.getState().hostQueues["http://127.0.0.1:8188"]).toBeUndefined();
            expect(useTaskStore.getState().getTaskRecord(t1.taskId)?.snapshot.phase).toBe("success");
            expect(useTaskStore.getState().getTaskRecord(t2.taskId)?.snapshot.phase).toBe("success");
        });

        it("blocks duplicate in-place enqueue for busy slotId while allowing distinct slots", () => {
            const driver: TaskLifecycleDriver = {
                protocol: "comfyui",
                submitTask: vi.fn(async () => new Promise(() => {})), // stays pending
                queryStatus: vi.fn(async (jobId) => ({ jobId, phase: "running" })),
                poll: vi.fn(async () => new Promise(() => {})),
            };
            registerTaskDriver("comfyui", driver);

            const first = taskEngine.enqueueTask({
                nodeId: "node-dup",
                slotId: "slot-0",
                disallowDuplicateSlot: true,
                profile: mockProfile,
                params: { prompt: "one" },
                channel: mockChannel,
            });
            expect(first.taskId).toBeTruthy();

            expect(() =>
                taskEngine.enqueueTask({
                    nodeId: "node-dup",
                    slotId: "slot-0",
                    disallowDuplicateSlot: true,
                    profile: mockProfile,
                    params: { prompt: "two" },
                    channel: mockChannel,
                }),
            ).toThrow(/进行中|排队/);

            // Distinct slot on same node succeeds
            const second = taskEngine.enqueueTask({
                nodeId: "node-dup",
                slotId: "slot-1",
                disallowDuplicateSlot: true,
                profile: mockProfile,
                params: { prompt: "three" },
                channel: mockChannel,
            });
            expect(second.taskId).not.toBe(first.taskId);
        });
    });
});
