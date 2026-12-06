import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CanvasTaskCenter } from "../canvas-task-center";
import { useTaskStore } from "@/stores/canvas/use-task-store";
import { taskEngine } from "@/services/api/task/engine";

vi.mock("react-i18next", async (importOriginal) => ({
    ...(await importOriginal<any>()),
    useTranslation: () => ({
        t: (key: string, opts?: any) => {
            if (key === "canvas.taskCenter.buttonText") return "任务";
            if (key === "canvas.taskCenter.buttonActive") return `任务 (${opts?.count})`;
            if (key === "canvas.taskCenter.buttonWithPending") return `⚡ ${opts?.running} 运行 (${opts?.pending} 排队)`;
            if (key === "canvas.taskCenter.title") return "任务中心";
            if (key === "canvas.taskCenter.emptyActive") return "暂无进行中的生成任务";
            if (key === "canvas.taskCenter.emptyCompleted") return "暂无已完成的任务记录";
            if (key === "canvas.taskCenter.tabActive") return `进行中 (${opts?.count})`;
            if (key === "canvas.taskCenter.tabCompleted") return `已完成 (${opts?.count})`;
            if (key === "canvas.taskCenter.taskQueued") return "本地排队";
            if (key === "canvas.taskCenter.taskPending") return "等待算力";
            if (key === "canvas.taskCenter.hostPausedNetwork") return "主机离线已暂停";
            if (key === "canvas.taskCenter.hostPausedManual") return "已手动暂停";
            if (key === "canvas.taskCenter.pauseHost") return "暂停派发";
            if (key === "canvas.taskCenter.resumeHost") return "继续派发";
            if (key === "canvas.taskCenter.clearQueued") return "清空排队";
            if (key === "canvas.taskCenter.fromOtherProject") return "其他画布";
            return key;
        },
    }),
}));

vi.mock("antd", () => ({
    Button: ({ children, onClick, className }: any) => React.createElement("button", { onClick, className }, children),
    Modal: { confirm: vi.fn() },
    Progress: () => React.createElement("div", { "data-testid": "progress" }),
    Tooltip: ({ children }: any) => children,
    Tabs: ({ items, activeKey }: any) => {
        const active = items.find((it: any) => it.key === activeKey) || items[0];
        return React.createElement("div", { "data-testid": "tabs" }, active?.children);
    },
    Popover: ({ children, content }: any) => React.createElement("div", { "data-testid": "popover-wrapper" }, children, content),
    message: { success: vi.fn(), info: vi.fn(), error: vi.fn() },
}));

describe("CanvasTaskCenter", () => {
    let root: Root;
    let container: HTMLDivElement;

    beforeEach(() => {
        useTaskStore.setState({
            activeTasks: {},
            nodeTaskMap: {},
            nodeTaskIds: {},
            taskRecords: {},
            hostQueues: {},
        });
        vi.stubGlobal("React", React);
        vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
        container = document.createElement("div");
        document.body.appendChild(container);
        root = createRoot(container);
    });

    afterEach(() => {
        act(() => {
            root.unmount();
        });
        container.remove();
        vi.restoreAllMocks();
    });

    it("renders idle state with default button text when no tasks exist", async () => {
        await act(async () => {
            root.render(<CanvasTaskCenter />);
        });

        expect(container.textContent).toContain("任务");
        expect(container.textContent).toContain("暂无进行中的生成任务");
    });

    it("renders running state with active count when tasks are in flight", async () => {
        useTaskStore.getState().recordTask({
            taskId: "job-run-1",
            nodeId: "node-1",
            nodeTitle: "image-01",
            modelName: "Z-Image-Turbo",
            promptDigest: "Cyberpunk girl portrait",
            createdAt: 1000,
            snapshot: {
                jobId: "job-run-1",
                phase: "running",
                progressPct: 45,
            },
        });

        await act(async () => {
            root.render(<CanvasTaskCenter />);
        });

        expect(container.textContent).toContain("任务 (1)");
        expect(container.textContent).toContain("image-01");
        expect(container.textContent).toContain("Z-Image-Turbo");
        expect(container.textContent).toContain("Cyberpunk girl portrait");
        expect(container.textContent).toContain("45%");
    });

    it("triggers onLocateNode when clicking task card", async () => {
        const onLocateNode = vi.fn();

        useTaskStore.getState().recordTask({
            taskId: "job-locate",
            nodeId: "node-target-99",
            nodeTitle: "image-99",
            createdAt: 1000,
            snapshot: {
                jobId: "job-locate",
                phase: "running",
                progressPct: 10,
            },
        });

        await act(async () => {
            root.render(<CanvasTaskCenter onLocateNode={onLocateNode} />);
        });

        const card = container.querySelector(".group.relative.cursor-pointer");
        expect(card).not.toBeNull();

        await act(async () => {
            card?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });

        expect(onLocateNode).toHaveBeenCalledWith("node-target-99");
    });

    it("triggers onCancelTask when clicking cancel button", async () => {
        const onCancelTask = vi.fn();

        useTaskStore.getState().recordTask({
            taskId: "job-cancel-test",
            nodeId: "node-cancel-99",
            nodeTitle: "image-cancel",
            createdAt: 1000,
            snapshot: {
                jobId: "job-cancel-test",
                phase: "running",
            },
        });

        await act(async () => {
            root.render(<CanvasTaskCenter onCancelTask={onCancelTask} />);
        });

        // Find the cancel button (with text-red-500)
        const cancelBtn = container.querySelector("button.text-red-500");
        expect(cancelBtn).not.toBeNull();

        await act(async () => {
            cancelBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });

        expect(onCancelTask).toHaveBeenCalledWith("node-cancel-99", "job-cancel-test");
    });

    it("renders idle text '任务' (never '任务 (8)') when only error/completed tasks exist", async () => {
        // Record 8 error tasks from past failed generations
        for (let i = 1; i <= 8; i++) {
            useTaskStore.getState().recordTask({
                taskId: `job-failed-${i}`,
                nodeId: `node-err-${i}`,
                nodeTitle: `image-failed-${i}`,
                createdAt: 1000 + i,
                snapshot: {
                    jobId: `job-failed-${i}`,
                    phase: "error",
                    error: "Failed to fetch ComfyUI: 404",
                },
            });
        }

        await act(async () => {
            root.render(<CanvasTaskCenter />);
        });

        // The button text must be "任务", NOT "任务 (8)"
        const button = container.querySelector("button");
        expect(button?.textContent).toBe("任务");
        // And the red status indicator is rendered
        const redDot = container.querySelector(".bg-red-500");
        expect(redDot).not.toBeNull();
    });

    it("clears completed/error tasks when clear button is clicked", async () => {
        useTaskStore.getState().recordTask({
            taskId: "job-failed-1",
            nodeId: "node-1",
            createdAt: 1000,
            snapshot: {
                jobId: "job-failed-1",
                phase: "error",
                error: "some error",
            },
        });

        await act(async () => {
            root.render(<CanvasTaskCenter />);
        });

        const clearBtn = container.querySelector("button.opacity-70");
        expect(clearBtn).not.toBeNull();

        await act(async () => {
            clearBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });

        expect(Object.keys(useTaskStore.getState().taskRecords).length).toBe(0);
    });

    it("renders local queued #N position, host pause controls, and cross-project locate badge", async () => {
        const onLocateTask = vi.fn();
        const resumeSpy = vi.spyOn(taskEngine, "resumeHost").mockResolvedValue(undefined);
        const clearSpy = vi.spyOn(taskEngine, "clearQueuedTasksForHost").mockReturnValue([]);

        useTaskStore.getState().enqueueTaskRecord({
            taskId: "t-run",
            nodeId: "n-1",
            nodeTitle: "当前图",
            projectId: "proj-a",
            projectTitle: "画布 A",
            channelId: "ch-1",
            channelName: "本地 8188",
            hostUrl: "http://127.0.0.1:8188",
            createdAt: 1000,
            snapshot: { jobId: "t-run", phase: "running", progressPct: 50 },
        });
        useTaskStore.getState().enqueueTaskRecord({
            taskId: "t-q1",
            nodeId: "n-2",
            nodeTitle: "跨项目图",
            projectId: "proj-b",
            projectTitle: "角色分镜",
            channelId: "ch-1",
            channelName: "本地 8188",
            hostUrl: "http://127.0.0.1:8188",
            createdAt: 2000,
            snapshot: { jobId: "t-q1", phase: "queued" },
        });
        useTaskStore.getState().setHostPaused("http://127.0.0.1:8188", true, "network", "连接超时");

        await act(async () => {
            root.render(<CanvasTaskCenter currentProjectId="proj-a" onLocateTask={onLocateTask} />);
        });

        expect(container.textContent).toContain("⚡ 1 运行 (1 排队)");
        expect(container.textContent).toContain("本地排队 #1");
        expect(container.textContent).toContain("主机离线已暂停");
        expect(container.textContent).toContain("角色分镜");

        // Click resume host button
        const resumeBtn = container.querySelector('[data-testid="resume-host-btn"]');
        expect(resumeBtn).not.toBeNull();
        await act(async () => {
            resumeBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });
        expect(resumeSpy).toHaveBeenCalledWith("http://127.0.0.1:8188");

        // Click clear queued button
        const clearQueuedBtn = container.querySelector('[data-testid="clear-queued-btn"]');
        expect(clearQueuedBtn).not.toBeNull();
        await act(async () => {
            clearQueuedBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });
        expect(clearSpy).toHaveBeenCalledWith("http://127.0.0.1:8188");

        // Click cross-project task card -> invokes onLocateTask with full record
        const cards = container.querySelectorAll(".group.relative.cursor-pointer");
        const crossProjCard = Array.from(cards).find((el) => el.textContent?.includes("跨项目图"));
        expect(crossProjCard).toBeDefined();
        await act(async () => {
            crossProjCard?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });
        expect(onLocateTask).toHaveBeenCalledWith(expect.objectContaining({ taskId: "t-q1", projectId: "proj-b", nodeId: "n-2" }));
    });
});
