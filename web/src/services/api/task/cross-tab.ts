import { nanoid } from "nanoid";
import { normalizeComputeHostUrl } from "./types";

export interface CrossTabCoordinator {
    withHostLock<T>(hostUrl: string, fn: () => Promise<T>): Promise<{ acquired: boolean; result?: T }>;
    broadcastStoreUpdate(): void;
    subscribeStoreUpdate(handler: () => void): () => void;
}

const HOST_LOCK_PREFIX = "infinite-canvas:host:";
const SYNC_CHANNEL_NAME = "infinite-canvas:task-sync";
const TAB_INSTANCE_ID = nanoid();

class BrowserCrossTabCoordinator implements CrossTabCoordinator {
    private inMemoryLocks = new Set<string>();
    private channel: BroadcastChannel | null = null;
    private listeners = new Set<() => void>();

    private ensureChannel(): BroadcastChannel | null {
        if (this.channel) return this.channel;
        if (typeof BroadcastChannel === "undefined") return null;
        try {
            const ch = new BroadcastChannel(SYNC_CHANNEL_NAME);
            ch.onmessage = (event: MessageEvent<{ senderId?: string; type?: string }>) => {
                if (!event?.data || event.data.senderId === TAB_INSTANCE_ID) return;
                if (event.data.type === "task_store_updated") {
                    for (const listener of this.listeners) {
                        listener();
                    }
                }
            };
            this.channel = ch;
            return ch;
        } catch {
            return null;
        }
    }

    async withHostLock<T>(hostUrl: string, fn: () => Promise<T>): Promise<{ acquired: boolean; result?: T }> {
        const normalized = normalizeComputeHostUrl(hostUrl) || hostUrl;
        if (!normalized) {
            return { acquired: false };
        }

        const nav = typeof navigator !== "undefined" ? (navigator as Navigator & { locks?: LockManager }) : undefined;
        if (nav?.locks?.request) {
            let acquired = false;
            let result: T | undefined;
            await nav.locks.request(
                `${HOST_LOCK_PREFIX}${normalized}`,
                { mode: "exclusive", ifAvailable: true },
                async (lock) => {
                    if (!lock) {
                        acquired = false;
                        return;
                    }
                    acquired = true;
                    result = await fn();
                },
            );
            return { acquired, result };
        }

        // Single-tab fallback for environments without Web Locks API (e.g. Node/jsdom/older browsers)
        if (this.inMemoryLocks.has(normalized)) {
            return { acquired: false };
        }
        this.inMemoryLocks.add(normalized);
        try {
            const result = await fn();
            return { acquired: true, result };
        } finally {
            this.inMemoryLocks.delete(normalized);
        }
    }

    broadcastStoreUpdate(): void {
        const ch = this.ensureChannel();
        if (!ch) return;
        try {
            ch.postMessage({ type: "task_store_updated", senderId: TAB_INSTANCE_ID, ts: Date.now() });
        } catch {
            // ignore closed channel errors
        }
    }

    subscribeStoreUpdate(handler: () => void): () => void {
        this.ensureChannel();
        this.listeners.add(handler);
        return () => {
            this.listeners.delete(handler);
        };
    }
}

const defaultCoordinator = new BrowserCrossTabCoordinator();
let activeCoordinator: CrossTabCoordinator = defaultCoordinator;

export function getCrossTabCoordinator(): CrossTabCoordinator {
    return activeCoordinator;
}

export function setCrossTabCoordinator(coordinator: CrossTabCoordinator): void {
    activeCoordinator = coordinator;
}

export function resetCrossTabCoordinator(): void {
    activeCoordinator = defaultCoordinator;
}
