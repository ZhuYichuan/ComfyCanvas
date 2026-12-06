import { describe, expect, it, beforeEach } from "vitest";
import {
    useTaskStore,
    useTaskQueueSummary,
    useTaskQueueList,
    TASK_STORE_KEY,
    type TaskItemRecord,
} from "../use-task-store";
import type { TaskSnapshot } from "@/services/api/task/types";

describe("useTaskStore", () => {
    beforeEach(() => {
        useTaskStore.setState({
            activeTasks: {},
            nodeTaskMap: {},
            nodeTaskIds: {},
            taskRecords: {},
            hostQueues: {},
        });
    });

    it("sets and gets task snapshot by taskId and nodeId", () => {
        const snapshot: TaskSnapshot = {
            jobId: "task-100",
            phase: "running",
            progressPct: 45,
            progressNode: { classType: "KSampler", step: 9, steps: 20 },
        };

        useTaskStore.getState().setTaskSnapshot("task-100", snapshot, "node-100");

        expect(useTaskStore.getState().getTaskSnapshot("task-100")).toEqual(snapshot);
        expect(useTaskStore.getState().getTaskByNodeId("node-100")).toEqual(snapshot);
    });

    it("removes task snapshot and cleans up nodeTaskMap", () => {
        const snapshot: TaskSnapshot = {
            jobId: "task-200",
            phase: "success",
        };

        useTaskStore.getState().setTaskSnapshot("task-200", snapshot, "node-200");
        expect(useTaskStore.getState().getTaskByNodeId("node-200")).toBeDefined();

        useTaskStore.getState().removeTask("task-200");

        expect(useTaskStore.getState().getTaskSnapshot("task-200")).toBeUndefined();
        expect(useTaskStore.getState().getTaskByNodeId("node-200")).toBeUndefined();
    });

    it("clears node task mapping without removing task snapshot", () => {
        const snapshot: TaskSnapshot = {
            jobId: "task-300",
            phase: "pending",
        };

        useTaskStore.getState().setTaskSnapshot("task-300", snapshot, "node-300");
        useTaskStore.getState().clearNodeTask("node-300");

        expect(useTaskStore.getState().getTaskByNodeId("node-300")).toBeUndefined();
        expect(useTaskStore.getState().getTaskSnapshot("task-300")).toEqual(snapshot);
    });

    it("subscribes to task store updates", () => {
        let notifiedSnapshot: TaskSnapshot | undefined;
        const unsubscribe = useTaskStore.subscribe((state) => {
            const taskId = state.nodeTaskMap["node-sub-1"];
            notifiedSnapshot = taskId ? state.activeTasks[taskId] : undefined;
        });

        useTaskStore.getState().setTaskSnapshot(
            "task-sub-1",
            { jobId: "task-sub-1", phase: "running", progressPct: 60 },
            "node-sub-1",
        );

        expect(notifiedSnapshot).toEqual({
            jobId: "task-sub-1",
            phase: "running",
            progressPct: 60,
        });

        unsubscribe();
    });

    describe("TaskItemRecord & Queue Hooks", () => {
        it("records task item with metadata and updates snapshot on progress", () => {
            useTaskStore.getState().recordTask({
                taskId: "job-item-1",
                nodeId: "node-img-1",
                nodeTitle: "image-01",
                nodeType: "image",
                modelName: "Z-Image-Turbo",
                promptDigest: "Cyberpunk cityscape with neon lights",
                createdAt: 1000,
            });

            const initialRec = useTaskStore.getState().getTaskRecord("job-item-1");
            expect(initialRec).toBeDefined();
            expect(initialRec?.nodeTitle).toBe("image-01");
            expect(initialRec?.snapshot.phase).toBe("pending");

            // Update snapshot
            useTaskStore.getState().setTaskSnapshot("job-item-1", {
                jobId: "job-item-1",
                phase: "running",
                progressPct: 50,
            });

            const updatedRec = useTaskStore.getState().getTaskRecord("job-item-1");
            expect(updatedRec?.snapshot.phase).toBe("running");
            expect(updatedRec?.snapshot.progressPct).toBe(50);
            expect(updatedRec?.settledAt).toBeUndefined();

            // Settle task
            useTaskStore.getState().setTaskSnapshot("job-item-1", {
                jobId: "job-item-1",
                phase: "success",
                artifacts: [{ type: "image", url: "http://example.com/out.png" }],
            });

            const settledRec = useTaskStore.getState().getTaskRecord("job-item-1");
            expect(settledRec?.snapshot.phase).toBe("success");
            expect(settledRec?.settledAt).toBeGreaterThan(0);
        });

        it("computes task queue summary correctly", () => {
            useTaskStore.getState().recordTask({
                taskId: "job-pending",
                nodeId: "node-1",
                createdAt: 1000,
                snapshot: { jobId: "job-pending", phase: "pending", queuePosition: 2 },
            });
            useTaskStore.getState().recordTask({
                taskId: "job-running",
                nodeId: "node-2",
                createdAt: 2000,
                snapshot: { jobId: "job-running", phase: "running", progressPct: 30 },
            });
            useTaskStore.getState().recordTask({
                taskId: "job-error",
                nodeId: "node-3",
                createdAt: 3000,
                snapshot: { jobId: "job-error", phase: "error", error: "OOM" },
            });
            useTaskStore.getState().recordTask({
                taskId: "job-success",
                nodeId: "node-4",
                createdAt: 4000,
                snapshot: { jobId: "job-success", phase: "success" },
            });

            const summary = useTaskStore.getState().getQueueSummary();
            expect(summary.totalCount).toBe(4);
            expect(summary.pendingCount).toBe(1);
            expect(summary.runningCount).toBe(1);
            expect(summary.activeCount).toBe(2);
            expect(summary.errorCount).toBe(1);
            expect(summary.hasError).toBe(true);
        });

        it("partitions active and completed tasks in useTaskQueueList and clears completed", () => {
            useTaskStore.getState().recordTask({
                taskId: "job-active-1",
                nodeId: "node-1",
                createdAt: 1000,
                snapshot: { jobId: "job-active-1", phase: "running" },
            });
            useTaskStore.getState().recordTask({
                taskId: "job-completed-1",
                nodeId: "node-2",
                createdAt: 2000,
                settledAt: 2500,
                snapshot: { jobId: "job-completed-1", phase: "success" },
            });
            useTaskStore.getState().recordTask({
                taskId: "job-cancelled-1",
                nodeId: "node-3",
                createdAt: 3000,
                settledAt: 3500,
                snapshot: { jobId: "job-cancelled-1", phase: "cancelled" },
            });

            const { activeList, completedList } = useTaskStore.getState().getQueueLists();
            expect(activeList).toHaveLength(1);
            expect(activeList[0].taskId).toBe("job-active-1");
            expect(completedList).toHaveLength(2);

            // Clear completed
            useTaskStore.getState().clearCompletedTasks();

            const postClear = useTaskStore.getState().getQueueLists();
            expect(postClear.activeList).toHaveLength(1);
            expect(postClear.completedList).toHaveLength(0);
        });

        it("exports TASK_STORE_KEY and initial hydrated status", () => {
            expect(TASK_STORE_KEY).toBe("infinite-canvas:task_store");
            expect(typeof useTaskStore.getState().hydrated).toBe("boolean");
        });

        it("supports 1:N nodeTaskIds, per-host FIFO queuePosition calculation, and host pause state", () => {
            const store = useTaskStore.getState();
            store.enqueueTaskRecord({
                taskId: "t-1",
                nodeId: "node-batch",
                slotId: "slot-1",
                channelId: "ch-1",
                hostUrl: "http://127.0.0.1:8188",
                createdAt: 1000,
                snapshot: { jobId: "t-1", phase: "running", progressPct: 20 },
            });
            store.enqueueTaskRecord({
                taskId: "t-2",
                nodeId: "node-batch",
                slotId: "slot-2",
                channelId: "ch-1",
                hostUrl: "http://127.0.0.1:8188",
                createdAt: 2000,
                snapshot: { jobId: "t-2", phase: "queued" },
            });
            store.enqueueTaskRecord({
                taskId: "t-3",
                nodeId: "node-other",
                channelId: "ch-1",
                hostUrl: "http://127.0.0.1:8188",
                createdAt: 3000,
                snapshot: { jobId: "t-3", phase: "queued" },
            });
            store.enqueueTaskRecord({
                taskId: "t-b1",
                nodeId: "node-b",
                channelId: "ch-2",
                hostUrl: "http://192.168.1.50:8188",
                createdAt: 1500,
                snapshot: { jobId: "t-b1", phase: "queued" },
            });

            // 1:N mapping
            expect(useTaskStore.getState().getTasksByNodeId("node-batch").map((r) => r.taskId)).toEqual(["t-1", "t-2"]);
            // Prioritizes running over queued for single-status view
            expect(useTaskStore.getState().getTaskByNodeId("node-batch")?.jobId).toBe("t-1");

            // Dynamic per-host FIFO queuePosition
            expect(useTaskStore.getState().getTaskRecord("t-2")?.snapshot.queuePosition).toBe(1);
            expect(useTaskStore.getState().getTaskRecord("t-3")?.snapshot.queuePosition).toBe(2);
            expect(useTaskStore.getState().getTaskRecord("t-b1")?.snapshot.queuePosition).toBe(1);

            // Next queued & in-flight helpers
            expect(useTaskStore.getState().getInFlightTaskForHost("http://127.0.0.1:8188")?.taskId).toBe("t-1");
            expect(useTaskStore.getState().getNextQueuedTaskForHost("http://127.0.0.1:8188")?.taskId).toBe("t-2");

            // Cancel t-2 locally and verify t-3 becomes #1
            useTaskStore.getState().setTaskSnapshot("t-2", { jobId: "t-2", phase: "cancelled" }, "node-batch");
            expect(useTaskStore.getState().getTaskRecord("t-3")?.snapshot.queuePosition).toBe(1);

            // Host pause & summary
            useTaskStore.getState().setHostPaused("http://127.0.0.1:8188", true, "network", "离线");
            const summary = useTaskStore.getState().getQueueSummary();
            expect(summary.runningCount).toBe(1);
            expect(summary.queuedCount).toBe(2);
            expect(summary.pausedHostCount).toBe(1);
            expect(summary.activeCount).toBe(3);
        });

        it("prunes settled history to latest 100 records while keeping all unsettled tasks intact", () => {
            const store = useTaskStore.getState();
            // Add 2 unsettled tasks (very old timestamps)
            store.enqueueTaskRecord({
                taskId: "unsettled-1",
                nodeId: "node-u1",
                channelId: "ch-1",
                hostUrl: "http://127.0.0.1:8188",
                createdAt: 1,
                snapshot: { jobId: "unsettled-1", phase: "queued" },
            });
            store.enqueueTaskRecord({
                taskId: "unsettled-2",
                nodeId: "node-u2",
                channelId: "ch-1",
                hostUrl: "http://127.0.0.1:8188",
                createdAt: 2,
                snapshot: { jobId: "unsettled-2", phase: "running" },
            });

            // Add 105 settled tasks
            for (let i = 1; i <= 105; i++) {
                store.enqueueTaskRecord({
                    taskId: `settled-${i}`,
                    nodeId: `node-s-${i}`,
                    channelId: "ch-1",
                    hostUrl: "http://127.0.0.1:8188",
                    createdAt: 100 + i,
                    payload: {
                        profileId: "image-z-turbo",
                        mode: "image",
                        params: {
                            prompt: "p",
                            references: [{ id: "r1", type: "image", storageKey: "image:k1", dataUrl: "data:image/png;base64,HUGE" }],
                        },
                    },
                    snapshot: { jobId: `settled-${i}`, phase: "pending" },
                });
                store.setTaskSnapshot(`settled-${i}`, {
                    jobId: `settled-${i}`,
                    phase: "success",
                    artifacts: [{ type: "image", url: "blob:x", storageKey: `image:out-${i}` }],
                }, `node-s-${i}`);
            }

            const { activeList, completedList } = useTaskStore.getState().getQueueLists();
            expect(activeList.map((r) => r.taskId)).toContain("unsettled-1");
            expect(activeList.map((r) => r.taskId)).toContain("unsettled-2");
            expect(completedList).toHaveLength(100);
            // Oldest 5 settled records were pruned
            expect(useTaskStore.getState().getTaskRecord("settled-1")).toBeUndefined();
            expect(useTaskStore.getState().getTaskRecord("settled-5")).toBeUndefined();
            expect(useTaskStore.getState().getTaskRecord("settled-6")).toBeDefined();
            expect(useTaskStore.getState().getTaskRecord("settled-105")).toBeDefined();
            // Settled heavy inline dataUrl stripped
            expect(useTaskStore.getState().getTaskRecord("settled-105")?.payload?.params?.references?.[0]?.dataUrl).toBeUndefined();
        });
    });
});
