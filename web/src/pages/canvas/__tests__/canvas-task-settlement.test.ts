import { beforeEach, describe, expect, it, vi } from "vitest";

import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";
import type { TaskItemRecord } from "@/stores/canvas/use-task-store";

vi.mock("@/services/image-storage", () => ({
    resolveImageUrl: vi.fn(async (key: string) => `blob:http://127.0.0.1:3000/fresh-${key}`),
    uploadImage: vi.fn(),
}));

vi.mock("@/services/file-storage", () => ({
    resolveMediaUrl: vi.fn(async (key: string) => `blob:http://127.0.0.1:3000/fresh-${key}`),
    uploadMediaFile: vi.fn(),
}));

import { resolveImageUrl } from "@/services/image-storage";
import { resolveMediaUrl } from "@/services/file-storage";
import {
    applySettledTaskToNodes,
    doesNodeNeedTaskClaim,
    resolveSettledArtifactMedia,
} from "../canvas-task-settlement";

function makeImageNode(overrides: Partial<CanvasNodeData["metadata"]> = {}): CanvasNodeData {
    return {
        id: "image-1",
        type: CanvasNodeType.Image,
        title: "image-01",
        position: { x: 0, y: 0 },
        width: 300,
        height: 300,
        metadata: {
            status: "success",
            content: "blob:http://127.0.0.1:3000/hydrated-live",
            storageKey: "image:eWcmi0F5myoKLCZMvdsHp",
            images: [
                {
                    id: "slot-1",
                    status: "success",
                    content: "blob:http://127.0.0.1:3000/hydrated-live",
                    storageKey: "image:eWcmi0F5myoKLCZMvdsHp",
                    naturalWidth: 1024,
                    naturalHeight: 1024,
                    bytes: 4337307,
                    mimeType: "image/png",
                },
            ],
            ...overrides,
        },
    };
}

function makeTaskRecord(overrides: Partial<TaskItemRecord> = {}): TaskItemRecord {
    return {
        taskId: "task-1",
        nodeId: "image-1",
        channelId: "lightcc-1",
        hostUrl: "https://example.lightcc.cloud",
        createdAt: 1,
        updatedAt: 2,
        snapshot: {
            jobId: "task-1",
            phase: "success",
            artifacts: [
                {
                    type: "image",
                    url: "blob:http://127.0.0.1:3000/stale-dead-url",
                    storageKey: "image:eWcmi0F5myoKLCZMvdsHp",
                    width: 1024,
                    height: 1024,
                },
            ],
        },
        ...overrides,
    };
}

describe("canvas-task-settlement stale blob URL regression", () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it("doesNodeNeedTaskClaim returns false for already-settled hydrated node and true when loading or jobId matches", () => {
        const settledNode = makeImageNode();
        const task = makeTaskRecord();
        expect(doesNodeNeedTaskClaim(settledNode, task)).toBe(false);

        const loadingNode = makeImageNode({ status: "loading", content: "", images: [] });
        expect(doesNodeNeedTaskClaim(loadingNode, task)).toBe(true);

        const matchingJobNode = makeImageNode({ jobId: "task-1" });
        expect(doesNodeNeedTaskClaim(matchingJobNode, task)).toBe(true);

        const emptySuccessNode = makeImageNode({ status: "idle", content: "", images: [] });
        expect(doesNodeNeedTaskClaim(emptySuccessNode, task)).toBe(true);
    });

    it("resolveSettledArtifactMedia resolves fresh live blob URL from storageKey instead of returning stale blob URL", async () => {
        const node = makeImageNode();
        const task = makeTaskRecord();

        const resolved = await resolveSettledArtifactMedia(node, task);
        expect(resolveImageUrl).toHaveBeenCalledWith(
            "image:eWcmi0F5myoKLCZMvdsHp",
            "blob:http://127.0.0.1:3000/stale-dead-url",
        );
        expect(resolved?.image?.url).toBe("blob:http://127.0.0.1:3000/fresh-image:eWcmi0F5myoKLCZMvdsHp");

        const result = applySettledTaskToNodes([node], task, resolved);
        expect(result.changed).toBe(true);
        expect(result.nodes[0].metadata?.content).toBe("blob:http://127.0.0.1:3000/fresh-image:eWcmi0F5myoKLCZMvdsHp");
        expect(result.nodes[0].metadata?.images?.[0].content).toBe(
            "blob:http://127.0.0.1:3000/fresh-image:eWcmi0F5myoKLCZMvdsHp",
        );
    });

    it("resolveSettledArtifactMedia resolves fresh live media URL for video/audio storageKey", async () => {
        const videoNode: CanvasNodeData = {
            id: "video-1",
            type: CanvasNodeType.Video,
            title: "video-01",
            position: { x: 0, y: 0 },
            width: 300,
            height: 300,
            metadata: { status: "loading" },
        };
        const videoTask = makeTaskRecord({
            nodeId: "video-1",
            snapshot: {
                jobId: "task-1",
                phase: "success",
                artifacts: [
                    {
                        type: "video",
                        url: "blob:http://127.0.0.1:3000/stale-video-url",
                        storageKey: "video:abc123",
                    },
                ],
            },
        });

        const resolved = await resolveSettledArtifactMedia(videoNode, videoTask);
        expect(resolveMediaUrl).toHaveBeenCalledWith(
            "video:abc123",
            "blob:http://127.0.0.1:3000/stale-video-url",
        );
        expect(resolved?.media?.url).toBe("blob:http://127.0.0.1:3000/fresh-video:abc123");
    });
});
