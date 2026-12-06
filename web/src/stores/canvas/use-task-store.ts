import { create } from "zustand";
import { persist, createJSONStorage } from "zustand/middleware";
import { localForageStorage } from "@/lib/localforage-storage";
import {
    normalizeComputeHostUrl,
    type FrozenTaskPayload,
    type HostQueueStatus,
    type TaskSnapshot,
} from "@/services/api/task/types";

export const TASK_HISTORY_LIMIT = 100;

let nextEnqueueSeq = 1;

export interface TaskItemRecord {
    taskId: string;
    enqueueSeq?: number;
    remoteJobId?: string;
    nodeId: string;
    slotId?: string;
    projectId?: string;
    projectTitle?: string;
    channelId?: string;
    channelName?: string;
    hostUrl?: string;
    dispatchedBaseUrl?: string;
    payload?: FrozenTaskPayload;
    nodeTitle?: string;
    nodeType?: "image" | "video" | "text" | "audio" | string;
    modelName?: string;
    promptDigest?: string;
    createdAt: number;
    startedAt?: number;
    settledAt?: number;
    snapshot: TaskSnapshot;
}

export interface TaskQueueSummary {
    activeCount: number;
    queuedCount: number;
    runningCount: number;
    pendingCount: number;
    pausedHostCount: number;
    errorCount: number;
    hasError: boolean;
    totalCount: number;
}

export interface TaskQueueLists {
    activeList: TaskItemRecord[];
    completedList: TaskItemRecord[];
}

export function isTerminalPhase(phase?: TaskSnapshot["phase"]): boolean {
    return phase === "success" || phase === "error" || phase === "cancelled" || phase === "lost";
}

export function isUnsettledPhase(phase?: TaskSnapshot["phase"]): boolean {
    return phase === "queued" || phase === "pending" || phase === "running";
}

function stripHeavyInlineDataFromPayload(payload?: FrozenTaskPayload): FrozenTaskPayload | undefined {
    if (!payload) return undefined;
    const refs = payload.params?.references;
    if (!refs?.length) return payload;
    let changed = false;
    const cleanedRefs = refs.map((ref) => {
        if (ref.storageKey && ref.dataUrl) {
            changed = true;
            const { dataUrl: _omit, ...rest } = ref;
            return rest;
        }
        return ref;
    });
    if (!changed) return payload;
    return {
        ...payload,
        params: {
            ...payload.params,
            references: cleanedRefs,
        },
    };
}

function recomputeQueuedPositions(
    taskRecords: Record<string, TaskItemRecord>,
    activeTasks: Record<string, TaskSnapshot>,
): { taskRecords: Record<string, TaskItemRecord>; activeTasks: Record<string, TaskSnapshot> } {
    const byHost = new Map<string, TaskItemRecord[]>();
    for (const rec of Object.values(taskRecords)) {
        if (rec.snapshot?.phase !== "queued") continue;
        const hostKey = normalizeComputeHostUrl(rec.hostUrl) || "__default__";
        const list = byHost.get(hostKey) || [];
        list.push(rec);
        byHost.set(hostKey, list);
    }

    let nextRecords = taskRecords;
    let nextActive = activeTasks;
    for (const list of byHost.values()) {
        list.sort(
            (a, b) =>
                a.createdAt - b.createdAt ||
                (a.enqueueSeq ?? 0) - (b.enqueueSeq ?? 0) ||
                a.taskId.localeCompare(b.taskId),
        );
        list.forEach((rec, idx) => {
            const pos = idx + 1;
            if (rec.snapshot.queuePosition !== pos) {
                if (nextRecords === taskRecords) nextRecords = { ...taskRecords };
                const updatedSnap: TaskSnapshot = { ...rec.snapshot, queuePosition: pos };
                nextRecords[rec.taskId] = { ...rec, snapshot: updatedSnap };
                if (nextActive === activeTasks) nextActive = { ...activeTasks };
                nextActive[rec.taskId] = updatedSnap;
            }
        });
    }
    return { taskRecords: nextRecords, activeTasks: nextActive };
}

function pruneSettledHistory(
    taskRecords: Record<string, TaskItemRecord>,
    nodeTaskIds: Record<string, string[]>,
    nodeTaskMap: Record<string, string>,
): {
    taskRecords: Record<string, TaskItemRecord>;
    nodeTaskIds: Record<string, string[]>;
    nodeTaskMap: Record<string, string>;
} {
    const settled: TaskItemRecord[] = [];
    for (const rec of Object.values(taskRecords)) {
        if (isTerminalPhase(rec.snapshot?.phase)) {
            settled.push(rec);
        }
    }
    if (settled.length <= TASK_HISTORY_LIMIT) {
        return { taskRecords, nodeTaskIds, nodeTaskMap };
    }

    settled.sort(
        (a, b) =>
            (b.settledAt || b.createdAt) - (a.settledAt || a.createdAt) ||
            b.createdAt - a.createdAt ||
            a.taskId.localeCompare(b.taskId),
    );
    const toRemove = new Set(settled.slice(TASK_HISTORY_LIMIT).map((r) => r.taskId));

    const nextRecords: Record<string, TaskItemRecord> = {};
    for (const [id, rec] of Object.entries(taskRecords)) {
        if (!toRemove.has(id)) nextRecords[id] = rec;
    }

    const nextNodeTaskIds: Record<string, string[]> = {};
    for (const [nodeId, ids] of Object.entries(nodeTaskIds)) {
        const filtered = ids.filter((id) => !toRemove.has(id));
        if (filtered.length > 0) nextNodeTaskIds[nodeId] = filtered;
    }

    const nextNodeTaskMap: Record<string, string> = {};
    for (const [nodeId, id] of Object.entries(nodeTaskMap)) {
        if (!toRemove.has(id)) {
            nextNodeTaskMap[nodeId] = id;
        } else if (nextNodeTaskIds[nodeId]?.length) {
            nextNodeTaskMap[nodeId] = nextNodeTaskIds[nodeId][nextNodeTaskIds[nodeId].length - 1];
        }
    }

    return { taskRecords: nextRecords, nodeTaskIds: nextNodeTaskIds, nodeTaskMap: nextNodeTaskMap };
}

function appendNodeTaskId(nodeTaskIds: Record<string, string[]>, nodeId: string | undefined, taskId: string): Record<string, string[]> {
    if (!nodeId) return nodeTaskIds;
    const existing = nodeTaskIds[nodeId] || [];
    if (existing.includes(taskId)) return nodeTaskIds;
    return { ...nodeTaskIds, [nodeId]: [...existing, taskId] };
}

let lastSummaryRecords: Record<string, TaskItemRecord> | null = null;
let lastSummaryHosts: Record<string, HostQueueStatus> | null = null;
let cachedSummary: TaskQueueSummary = {
    activeCount: 0,
    queuedCount: 0,
    runningCount: 0,
    pendingCount: 0,
    pausedHostCount: 0,
    errorCount: 0,
    hasError: false,
    totalCount: 0,
};

let lastListRecords: Record<string, TaskItemRecord> | null = null;
let cachedLists: TaskQueueLists = {
    activeList: [],
    completedList: [],
};

function computeQueueSummary(
    taskRecords: Record<string, TaskItemRecord>,
    hostQueues: Record<string, HostQueueStatus>,
): TaskQueueSummary {
    if (taskRecords === lastSummaryRecords && hostQueues === lastSummaryHosts) return cachedSummary;
    const records = Object.values(taskRecords);
    let queuedCount = 0;
    let runningCount = 0;
    let pendingCount = 0;
    let errorCount = 0;

    for (const record of records) {
        const phase = record.snapshot?.phase;
        if (phase === "queued") queuedCount++;
        else if (phase === "running") runningCount++;
        else if (phase === "pending") pendingCount++;
        else if (phase === "error") errorCount++;
    }

    let pausedHostCount = 0;
    for (const host of Object.values(hostQueues)) {
        if (host.paused) pausedHostCount++;
    }

    lastSummaryRecords = taskRecords;
    lastSummaryHosts = hostQueues;
    cachedSummary = {
        totalCount: records.length,
        queuedCount,
        runningCount,
        pendingCount,
        activeCount: queuedCount + runningCount + pendingCount,
        pausedHostCount,
        errorCount,
        hasError: errorCount > 0,
    };
    return cachedSummary;
}

function computeQueueLists(taskRecords: Record<string, TaskItemRecord>): TaskQueueLists {
    if (taskRecords === lastListRecords) return cachedLists;
    const records = Object.values(taskRecords);
    const activeList: TaskItemRecord[] = [];
    const completedList: TaskItemRecord[] = [];

    for (const record of records) {
        const phase = record.snapshot?.phase;
        if (isUnsettledPhase(phase)) {
            activeList.push(record);
        } else {
            completedList.push(record);
        }
    }

    const phasePriority: Record<string, number> = { running: 0, pending: 1, queued: 2 };
    activeList.sort((a, b) => {
        const pa = phasePriority[a.snapshot.phase] ?? 3;
        const pb = phasePriority[b.snapshot.phase] ?? 3;
        if (pa !== pb) return pa - pb;
        // running/pending: newest first; queued: FIFO (earliest createdAt first)
        if (a.snapshot.phase === "queued" && b.snapshot.phase === "queued") {
            return (
                a.createdAt - b.createdAt ||
                (a.enqueueSeq ?? 0) - (b.enqueueSeq ?? 0) ||
                a.taskId.localeCompare(b.taskId)
            );
        }
        return b.createdAt - a.createdAt;
    });
    completedList.sort(
        (a, b) =>
            (b.settledAt || b.createdAt) - (a.settledAt || a.createdAt) ||
            b.createdAt - a.createdAt ||
            a.taskId.localeCompare(b.taskId),
    );

    lastListRecords = taskRecords;
    cachedLists = { activeList, completedList };
    return cachedLists;
}

const EMPTY_TASKS: TaskItemRecord[] = [];

function pickPriorityActiveTask(
    nodeId: string,
    state: Pick<TaskStoreState, "nodeTaskIds" | "nodeTaskMap" | "activeTasks" | "taskRecords">,
): TaskSnapshot | undefined {
    const ids = state.nodeTaskIds[nodeId];
    if (ids?.length) {
        let bestPending: TaskSnapshot | undefined;
        let bestQueued: TaskSnapshot | undefined;
        for (const id of ids) {
            const snap = state.activeTasks[id] || state.taskRecords[id]?.snapshot;
            if (!snap || isTerminalPhase(snap.phase)) continue;
            if (snap.phase === "running") return snap;
            if (snap.phase === "pending" && !bestPending) bestPending = snap;
            if (snap.phase === "queued" && !bestQueued) bestQueued = snap;
        }
        if (bestPending) return bestPending;
        if (bestQueued) return bestQueued;
    }
    const fallbackId = state.nodeTaskMap[nodeId];
    return fallbackId ? state.activeTasks[fallbackId] : undefined;
}

export interface TaskStoreState {
    hydrated: boolean;
    activeTasks: Record<string, TaskSnapshot>;
    nodeTaskMap: Record<string, string>;
    nodeTaskIds: Record<string, string[]>;
    taskRecords: Record<string, TaskItemRecord>;
    hostQueues: Record<string, HostQueueStatus>;
    setTaskSnapshot: (taskId: string, snapshot: TaskSnapshot, nodeId?: string) => void;
    recordTask: (record: Omit<TaskItemRecord, "snapshot"> & { snapshot?: TaskSnapshot }) => void;
    enqueueTaskRecord: (record: Omit<TaskItemRecord, "snapshot"> & { snapshot?: TaskSnapshot }) => void;
    markTaskDispatched: (taskId: string, remoteJobId: string, dispatchedBaseUrl: string) => void;
    updateTaskRecord: (taskId: string, patch: Partial<TaskItemRecord>) => void;
    setHostPaused: (hostUrl: string, paused: boolean, reason?: "network" | "manual", message?: string) => void;
    clearQueuedTasksForHost: (hostUrl: string) => string[];
    removeTask: (taskId: string) => void;
    clearNodeTask: (nodeId: string) => void;
    clearCompletedTasks: () => void;
    clearAllTasks: () => void;
    getTaskSnapshot: (taskId: string) => TaskSnapshot | undefined;
    getTaskByNodeId: (nodeId: string) => TaskSnapshot | undefined;
    getTasksByNodeId: (nodeId: string) => TaskItemRecord[];
    getTaskRecord: (taskId: string) => TaskItemRecord | undefined;
    getNextQueuedTaskForHost: (hostUrl: string) => TaskItemRecord | undefined;
    getInFlightTaskForHost: (hostUrl: string) => TaskItemRecord | undefined;
    getQueueSummary: () => TaskQueueSummary;
    getQueueLists: () => TaskQueueLists;
}

export const TASK_STORE_KEY = "infinite-canvas:task_store";

export const useTaskStore = create<TaskStoreState>()(
    persist(
        (set, get) => ({
            hydrated: false,
            activeTasks: {},
            nodeTaskMap: {},
            nodeTaskIds: {},
            taskRecords: {},
            hostQueues: {},

            setTaskSnapshot: (taskId, snapshot, nodeId) =>
                set((state) => {
                    const isSettled = isTerminalPhase(snapshot.phase);
                    const nextActive = { ...state.activeTasks };
                    if (isSettled) {
                        delete nextActive[taskId];
                    } else {
                        nextActive[taskId] = snapshot;
                    }

                    const existingRecord = state.taskRecords[taskId];
                    const resolvedNodeId = nodeId || existingRecord?.nodeId || state.nodeTaskMap[taskId] || "";
                    const nextMap = resolvedNodeId ? { ...state.nodeTaskMap, [resolvedNodeId]: taskId } : state.nodeTaskMap;
                    const nextNodeTaskIds = appendNodeTaskId(state.nodeTaskIds, resolvedNodeId, taskId);

                    const mergedSnapshot: TaskSnapshot = {
                        ...snapshot,
                        jobId: taskId,
                        remoteJobId: snapshot.remoteJobId ?? existingRecord?.remoteJobId ?? existingRecord?.snapshot?.remoteJobId,
                    };

                    const nextRecord: TaskItemRecord = existingRecord
                        ? {
                              ...existingRecord,
                              remoteJobId: mergedSnapshot.remoteJobId ?? existingRecord.remoteJobId,
                              snapshot: mergedSnapshot,
                              startedAt:
                                  existingRecord.startedAt ??
                                  (mergedSnapshot.phase === "pending" || mergedSnapshot.phase === "running" ? Date.now() : undefined),
                              settledAt: isSettled ? existingRecord.settledAt || Date.now() : undefined,
                              payload: isSettled ? stripHeavyInlineDataFromPayload(existingRecord.payload) : existingRecord.payload,
                          }
                        : {
                              taskId,
                              remoteJobId: mergedSnapshot.remoteJobId,
                              nodeId: resolvedNodeId,
                              createdAt: Date.now(),
                              startedAt: mergedSnapshot.phase === "pending" || mergedSnapshot.phase === "running" ? Date.now() : undefined,
                              settledAt: isSettled ? Date.now() : undefined,
                              snapshot: mergedSnapshot,
                          };

                    if (!isSettled) {
                        nextActive[taskId] = mergedSnapshot;
                    }

                    let nextRecords: Record<string, TaskItemRecord> = { ...state.taskRecords, [taskId]: nextRecord };
                    const recomputed = recomputeQueuedPositions(nextRecords, nextActive);
                    nextRecords = recomputed.taskRecords;
                    const recomputedActive = recomputed.activeTasks;

                    if (isSettled) {
                        const pruned = pruneSettledHistory(nextRecords, nextNodeTaskIds, nextMap);
                        return {
                            activeTasks: recomputedActive,
                            nodeTaskMap: pruned.nodeTaskMap,
                            nodeTaskIds: pruned.nodeTaskIds,
                            taskRecords: pruned.taskRecords,
                        };
                    }

                    return {
                        activeTasks: recomputedActive,
                        nodeTaskMap: nextMap,
                        nodeTaskIds: nextNodeTaskIds,
                        taskRecords: nextRecords,
                    };
                }),

            recordTask: (record) => get().enqueueTaskRecord(record),

            enqueueTaskRecord: (record) =>
                set((state) => {
                    const initialSnapshot: TaskSnapshot = record.snapshot || {
                        jobId: record.taskId,
                        phase: "pending",
                        queuePosition: 1,
                    };
                    const normalizedHost = record.hostUrl ? normalizeComputeHostUrl(record.hostUrl) : "";
                    const isSettled = isTerminalPhase(initialSnapshot.phase);
                    const item: TaskItemRecord = {
                        ...record,
                        enqueueSeq: record.enqueueSeq ?? nextEnqueueSeq++,
                        hostUrl: normalizedHost || record.hostUrl,
                        payload: isSettled
                            ? stripHeavyInlineDataFromPayload(record.payload)
                            : stripHeavyInlineDataFromPayload(record.payload),
                        snapshot: {
                            ...initialSnapshot,
                            jobId: record.taskId,
                            remoteJobId: record.remoteJobId ?? initialSnapshot.remoteJobId,
                        },
                        createdAt: record.createdAt || Date.now(),
                        settledAt: isSettled ? record.settledAt || Date.now() : record.settledAt,
                    };

                    const nextActive = { ...state.activeTasks };
                    if (isSettled) {
                        delete nextActive[record.taskId];
                    } else {
                        nextActive[record.taskId] = item.snapshot;
                    }

                    const nextMap = record.nodeId ? { ...state.nodeTaskMap, [record.nodeId]: record.taskId } : state.nodeTaskMap;
                    const nextNodeTaskIds = appendNodeTaskId(state.nodeTaskIds, record.nodeId, record.taskId);
                    const rawRecords = { ...state.taskRecords, [record.taskId]: item };
                    const recomputed = recomputeQueuedPositions(rawRecords, nextActive);
                    const pruned = isSettled
                        ? pruneSettledHistory(recomputed.taskRecords, nextNodeTaskIds, nextMap)
                        : { taskRecords: recomputed.taskRecords, nodeTaskIds: nextNodeTaskIds, nodeTaskMap: nextMap };

                    return {
                        activeTasks: recomputed.activeTasks,
                        nodeTaskMap: pruned.nodeTaskMap,
                        nodeTaskIds: pruned.nodeTaskIds,
                        taskRecords: pruned.taskRecords,
                    };
                }),

            markTaskDispatched: (taskId, remoteJobId, dispatchedBaseUrl) =>
                set((state) => {
                    const existing = state.taskRecords[taskId];
                    if (!existing) return state;
                    const nextSnap: TaskSnapshot = {
                        ...existing.snapshot,
                        remoteJobId,
                        phase: existing.snapshot.phase === "queued" ? "pending" : existing.snapshot.phase,
                        queuePosition: undefined,
                    };
                    const nextRecords = {
                        ...state.taskRecords,
                        [taskId]: {
                            ...existing,
                            remoteJobId,
                            dispatchedBaseUrl,
                            startedAt: existing.startedAt || Date.now(),
                            snapshot: nextSnap,
                        },
                    };
                    const nextActive = { ...state.activeTasks, [taskId]: nextSnap };
                    const recomputed = recomputeQueuedPositions(nextRecords, nextActive);
                    return {
                        taskRecords: recomputed.taskRecords,
                        activeTasks: recomputed.activeTasks,
                    };
                }),

            updateTaskRecord: (taskId, patch) =>
                set((state) => {
                    const existing = state.taskRecords[taskId];
                    if (!existing) return state;
                    const updated: TaskItemRecord = { ...existing, ...patch };
                    const nextRecords = { ...state.taskRecords, [taskId]: updated };
                    const nextActive = patch.snapshot
                        ? { ...state.activeTasks, [taskId]: patch.snapshot }
                        : state.activeTasks;
                    const recomputed = recomputeQueuedPositions(nextRecords, nextActive);
                    return {
                        taskRecords: recomputed.taskRecords,
                        activeTasks: recomputed.activeTasks,
                    };
                }),

            setHostPaused: (hostUrl, paused, reason, message) =>
                set((state) => {
                    const normalized = normalizeComputeHostUrl(hostUrl);
                    if (!normalized) return state;
                    if (!paused) {
                        const nextHosts = { ...state.hostQueues };
                        delete nextHosts[normalized];
                        return { hostQueues: nextHosts };
                    }
                    return {
                        hostQueues: {
                            ...state.hostQueues,
                            [normalized]: {
                                hostUrl: normalized,
                                paused: true,
                                pauseReason: reason || "manual",
                                pauseMessage: message,
                                pausedAt: Date.now(),
                                lastError: reason === "network" ? message : undefined,
                            },
                        },
                    };
                }),

            clearQueuedTasksForHost: (hostUrl) => {
                const normalized = normalizeComputeHostUrl(hostUrl);
                const cancelledIds: string[] = [];
                set((state) => {
                    const nextRecords = { ...state.taskRecords };
                    const nextActive = { ...state.activeTasks };
                    const now = Date.now();
                    for (const [id, rec] of Object.entries(state.taskRecords)) {
                        if (rec.snapshot.phase === "queued" && normalizeComputeHostUrl(rec.hostUrl) === normalized) {
                            cancelledIds.push(id);
                            delete nextActive[id];
                            nextRecords[id] = {
                                ...rec,
                                settledAt: now,
                                payload: stripHeavyInlineDataFromPayload(rec.payload),
                                snapshot: {
                                    ...rec.snapshot,
                                    phase: "cancelled",
                                    queuePosition: undefined,
                                    error: "已清空本地排队任务",
                                },
                            };
                        }
                    }
                    if (!cancelledIds.length) return state;
                    const recomputed = recomputeQueuedPositions(nextRecords, nextActive);
                    const pruned = pruneSettledHistory(recomputed.taskRecords, state.nodeTaskIds, state.nodeTaskMap);
                    return {
                        activeTasks: recomputed.activeTasks,
                        taskRecords: pruned.taskRecords,
                        nodeTaskIds: pruned.nodeTaskIds,
                        nodeTaskMap: pruned.nodeTaskMap,
                    };
                });
                return cancelledIds;
            },

            removeTask: (taskId) =>
                set((state) => {
                    const nextTasks = { ...state.activeTasks };
                    delete nextTasks[taskId];
                    const nextMap = { ...state.nodeTaskMap };
                    for (const [nodeId, id] of Object.entries(nextMap)) {
                        if (id === taskId) delete nextMap[nodeId];
                    }
                    const nextNodeTaskIds: Record<string, string[]> = {};
                    for (const [nodeId, ids] of Object.entries(state.nodeTaskIds)) {
                        const filtered = ids.filter((id) => id !== taskId);
                        if (filtered.length > 0) {
                            nextNodeTaskIds[nodeId] = filtered;
                            if (!nextMap[nodeId]) nextMap[nodeId] = filtered[filtered.length - 1];
                        }
                    }
                    const nextRecords = { ...state.taskRecords };
                    delete nextRecords[taskId];
                    const recomputed = recomputeQueuedPositions(nextRecords, nextTasks);
                    return {
                        activeTasks: recomputed.activeTasks,
                        nodeTaskMap: nextMap,
                        nodeTaskIds: nextNodeTaskIds,
                        taskRecords: recomputed.taskRecords,
                    };
                }),

            clearNodeTask: (nodeId) =>
                set((state) => {
                    const nextMap = { ...state.nodeTaskMap };
                    delete nextMap[nodeId];
                    const nextNodeTaskIds = { ...state.nodeTaskIds };
                    delete nextNodeTaskIds[nodeId];
                    return { nodeTaskMap: nextMap, nodeTaskIds: nextNodeTaskIds };
                }),

            clearCompletedTasks: () =>
                set((state) => {
                    const nextRecords: Record<string, TaskItemRecord> = {};
                    const nextActive: Record<string, TaskSnapshot> = {};
                    const keptIds = new Set<string>();
                    for (const [id, rec] of Object.entries(state.taskRecords)) {
                        const phase = rec.snapshot?.phase;
                        if (isUnsettledPhase(phase)) {
                            nextRecords[id] = rec;
                            keptIds.add(id);
                            if (state.activeTasks[id]) {
                                nextActive[id] = state.activeTasks[id];
                            }
                        }
                    }
                    const nextNodeTaskIds: Record<string, string[]> = {};
                    for (const [nodeId, ids] of Object.entries(state.nodeTaskIds)) {
                        const filtered = ids.filter((id) => keptIds.has(id));
                        if (filtered.length > 0) nextNodeTaskIds[nodeId] = filtered;
                    }
                    const nextNodeTaskMap: Record<string, string> = {};
                    for (const [nodeId, id] of Object.entries(state.nodeTaskMap)) {
                        if (keptIds.has(id)) nextNodeTaskMap[nodeId] = id;
                    }
                    return {
                        taskRecords: nextRecords,
                        activeTasks: nextActive,
                        nodeTaskIds: nextNodeTaskIds,
                        nodeTaskMap: nextNodeTaskMap,
                    };
                }),

            clearAllTasks: () =>
                set(() => ({
                    activeTasks: {},
                    nodeTaskMap: {},
                    nodeTaskIds: {},
                    taskRecords: {},
                    hostQueues: {},
                })),

            getTaskSnapshot: (taskId) => get().activeTasks[taskId] || get().taskRecords[taskId]?.snapshot,

            getTaskByNodeId: (nodeId) => {
                const state = get();
                const active = pickPriorityActiveTask(nodeId, state);
                if (active) return active;
                const taskId = state.nodeTaskMap[nodeId];
                return taskId ? state.getTaskSnapshot(taskId) : undefined;
            },

            getTasksByNodeId: (nodeId) => {
                const state = get();
                const ids = state.nodeTaskIds[nodeId];
                if (ids?.length) {
                    return ids
                        .map((id) => state.taskRecords[id])
                        .filter((r): r is TaskItemRecord => Boolean(r));
                }
                const singleId = state.nodeTaskMap[nodeId];
                const rec = singleId ? state.taskRecords[singleId] : undefined;
                return rec ? [rec] : EMPTY_TASKS;
            },

            getTaskRecord: (taskId) => get().taskRecords[taskId],

            getNextQueuedTaskForHost: (hostUrl) => {
                const normalized = normalizeComputeHostUrl(hostUrl);
                const queued = Object.values(get().taskRecords).filter(
                    (rec) => rec.snapshot.phase === "queued" && normalizeComputeHostUrl(rec.hostUrl) === normalized,
                );
                queued.sort(
                    (a, b) =>
                        a.createdAt - b.createdAt ||
                        (a.enqueueSeq ?? 0) - (b.enqueueSeq ?? 0) ||
                        a.taskId.localeCompare(b.taskId),
                );
                return queued[0];
            },

            getInFlightTaskForHost: (hostUrl) => {
                const normalized = normalizeComputeHostUrl(hostUrl);
                return Object.values(get().taskRecords).find(
                    (rec) =>
                        (rec.snapshot.phase === "pending" || rec.snapshot.phase === "running") &&
                        normalizeComputeHostUrl(rec.hostUrl) === normalized,
                );
            },

            getQueueSummary: () => computeQueueSummary(get().taskRecords, get().hostQueues),

            getQueueLists: () => computeQueueLists(get().taskRecords),
        }),
        {
            name: TASK_STORE_KEY,
            storage: createJSONStorage(() => localForageStorage),
            partialize: (state) => ({
                activeTasks: state.activeTasks,
                nodeTaskMap: state.nodeTaskMap,
                nodeTaskIds: state.nodeTaskIds,
                taskRecords: state.taskRecords,
                hostQueues: state.hostQueues,
            }),
            onRehydrateStorage: () => () => {
                useTaskStore.setState({ hydrated: true });
            },
        },
    ),
);

export function useTaskStatus(nodeId: string): TaskSnapshot | undefined {
    return useTaskStore((state) => pickPriorityActiveTask(nodeId, state));
}

export function useNodeTasks(nodeId: string): TaskItemRecord[] {
    const nodeTaskIds = useTaskStore((state) => state.nodeTaskIds[nodeId]);
    const fallbackTaskId = useTaskStore((state) => state.nodeTaskMap[nodeId]);
    const taskRecords = useTaskStore((state) => state.taskRecords);

    if (nodeTaskIds?.length) {
        const list = nodeTaskIds.map((id) => taskRecords[id]).filter((r): r is TaskItemRecord => Boolean(r));
        return list.length > 0 ? list : EMPTY_TASKS;
    }
    if (fallbackTaskId && taskRecords[fallbackTaskId]) {
        return [taskRecords[fallbackTaskId]];
    }
    return EMPTY_TASKS;
}

export function useHostQueues(): Record<string, HostQueueStatus> {
    return useTaskStore((state) => state.hostQueues);
}

export function useTaskQueueSummary(): TaskQueueSummary {
    return useTaskStore((state) => computeQueueSummary(state.taskRecords, state.hostQueues));
}

export function useTaskQueueList(): TaskQueueLists {
    return useTaskStore((state) => computeQueueLists(state.taskRecords));
}
