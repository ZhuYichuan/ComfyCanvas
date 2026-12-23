import { App, Button, Popover, Tag } from "antd";
import { Clock, Cloud, Play, PowerOff, RefreshCw, Settings, Wallet } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { canvasThemes } from "@/lib/canvas-theme";
import { getLightccStatusLabel, isLightccTransitionalStatus } from "@/services/api/lightcc";
import { useConfigStore } from "@/stores/use-config-store";
import { isLightccManagedChannel, useLightccStore } from "@/stores/use-lightcc-store";
import { useThemeStore } from "@/stores/use-theme-store";

export function CanvasLightccStatus() {
    const { message, notification } = App.useApp();
    const colorTheme = useThemeStore((state) => state.theme);
    const theme = canvasThemes[colorTheme];
    const channels = useConfigStore((state) => state.config.channels);
    const openConfigDialog = useConfigStore((state) => state.openConfigDialog);

    const apiKey = useLightccStore((s) => s.apiKey);
    const balance = useLightccStore((s) => s.balance);
    const applications = useLightccStore((s) => s.applications);
    const loading = useLightccStore((s) => s.loading);
    const busyAppIds = useLightccStore((s) => s.busyAppIds);
    const blockedSubmission = useLightccStore((s) => s.blockedSubmission);
    const clearBlockedSubmission = useLightccStore((s) => s.clearBlockedSubmission);
    const refreshAll = useLightccStore((s) => s.refreshAll);
    const startInstance = useLightccStore((s) => s.startInstance);
    const stopInstance = useLightccStore((s) => s.stopInstance);
    const scheduleTimedStop = useLightccStore((s) => s.scheduleTimedStop);
    const setRechargeModalOpen = useLightccStore((s) => s.setRechargeModalOpen);

    const [open, setOpen] = useState(false);

    const managedChannels = useMemo(
        () => channels.filter((ch) => isLightccManagedChannel(ch)),
        [channels],
    );

    const syncedKeyRef = useRef<string>("");
    useEffect(() => {
        const key = apiKey.trim();
        if (!key || managedChannels.length === 0) return;
        if (syncedKeyRef.current === key) return;
        syncedKeyRef.current = key;
        void refreshAll().catch(() => undefined);
    }, [apiKey, managedChannels.length, refreshAll]);

    // 监听关机/不可用态提交拦截，弹出明确提示与一键开机操作
    useEffect(() => {
        if (!blockedSubmission) return;
        const { appId, canStart, message: errMsg, timestamp } = blockedSubmission;
        const key = `lightcc-blocked-${timestamp}`;
        notification.warning({
            key,
            message: "LightCC 实例未就绪",
            description: errMsg,
            duration: 8,
            btn: canStart && apiKey.trim() ? (
                <Button
                    size="small"
                    type="primary"
                    icon={<Play className="size-3" />}
                    onClick={() => {
                        notification.destroy(key);
                        void startInstance(appId, 2)
                            .then(() => message.success("已发起开机（2 小时后自动关机），就绪后可重新生成"))
                            .catch((e) => message.error(e instanceof Error ? e.message : "开机失败"));
                    }}
                >
                    一键开机 (2h定时)
                </Button>
            ) : (
                <Button
                    size="small"
                    onClick={() => {
                        notification.destroy(key);
                        openConfigDialog(false, "channels");
                    }}
                >
                    前往渠道设置
                </Button>
            ),
        });
        clearBlockedSubmission();
    }, [apiKey, blockedSubmission, clearBlockedSubmission, message, notification, openConfigDialog, startInstance]);

    // 仅当存在 LightCC 受管渠道时显示画布顶部极简状态
    if (managedChannels.length === 0) return null;

    const primaryChannel = managedChannels[0];
    const primaryAppId = primaryChannel.cloudProvider.appId;
    const primaryLive = applications.find((item) => item.aId === primaryAppId);
    const primaryStatus = String(primaryLive?.aStatus ?? primaryChannel.cloudProvider.status ?? "5");
    const isRunning = primaryStatus === "1";
    const isTransitional = isLightccTransitionalStatus(primaryStatus);
    const dotColor = isRunning ? "#22c55e" : isTransitional ? "#f59e0b" : theme.node.muted;

    const gpuSummary = primaryLive?.gpuModel || primaryChannel.cloudProvider.gpuModel || "LightCC";
    const balanceSummary = balance ? `¥${balance.balance.toFixed(2)}` : "";

    const content = (
        <div className="w-80 space-y-3">
            <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold">
                    <Cloud className="size-3.5 text-blue-500" />
                    <span>LightCC 算力状态</span>
                </div>
                <div className="flex items-center gap-1">
                    {apiKey.trim() && (
                        <>
                            <Button
                                size="small"
                                type="text"
                                icon={<RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} />}
                                onClick={() => void refreshAll().catch(() => undefined)}
                            />
                            <Button
                                size="small"
                                type="text"
                                icon={<Wallet className="size-3.5" />}
                                onClick={() => {
                                    setOpen(false);
                                    setRechargeModalOpen(true);
                                }}
                            >
                                充值
                            </Button>
                        </>
                    )}
                </div>
            </div>

            {balance && (
                <div className="flex items-center justify-between rounded-md bg-stone-50 px-2.5 py-1.5 text-xs dark:bg-stone-900/50">
                    <span>
                        余额 <strong>¥{balance.balance.toFixed(2)}</strong>
                    </span>
                    <span className="text-stone-500">代金券 ¥{balance.voucher.toFixed(2)}</span>
                </div>
            )}

            <div className="space-y-2">
                {managedChannels.map((ch) => {
                    const appId = ch.cloudProvider.appId;
                    const live = applications.find((a) => a.aId === appId);
                    const status = String(live?.aStatus ?? ch.cloudProvider.status ?? "5");
                    const timedStopAt = live?.timedStopAt ?? ch.cloudProvider.timedStopAt;
                    const busy = Boolean(busyAppIds[appId]);

                    return (
                        <div key={ch.id} className="space-y-1.5 rounded-md border border-stone-200 p-2.5 text-xs dark:border-stone-800">
                            <div className="flex items-center justify-between gap-2">
                                <span className="truncate font-medium">{ch.name}</span>
                                <Tag color={status === "1" ? "success" : status === "2" ? "default" : "processing"}>
                                    {getLightccStatusLabel(status)}
                                </Tag>
                            </div>
                            {timedStopAt && status === "1" && (
                                <div className="flex items-center gap-1 text-[11px] text-amber-600 dark:text-amber-400">
                                    <Clock className="size-3" />
                                    <span>定时关机：{timedStopAt.slice(5, 16)}</span>
                                </div>
                            )}
                            {apiKey.trim() && (
                                <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                                    {status === "2" && (
                                        <Button
                                            size="small"
                                            type="primary"
                                            icon={<Play className="size-3" />}
                                            loading={busy}
                                            onClick={() =>
                                                void startInstance(appId, 2)
                                                    .then(() => message.success("已发起开机（2 小时后自动关机）"))
                                                    .catch((e) => message.error(e instanceof Error ? e.message : "开机失败"))
                                            }
                                        >
                                            开机 (2h定时)
                                        </Button>
                                    )}
                                    {status === "1" && (
                                        <>
                                            <Button
                                                size="small"
                                                icon={<Clock className="size-3" />}
                                                loading={busy}
                                                onClick={() =>
                                                    void scheduleTimedStop(appId, 2)
                                                        .then((t) => message.success(`已延长定时关机至 ${t}`))
                                                        .catch((e) => message.error(e instanceof Error ? e.message : "设置失败"))
                                                }
                                            >
                                                延2h
                                            </Button>
                                            <Button
                                                size="small"
                                                danger
                                                icon={<PowerOff className="size-3" />}
                                                loading={busy}
                                                onClick={() =>
                                                    void stopInstance(appId)
                                                        .then(() => message.success("已发送关机指令"))
                                                        .catch((e) => message.error(e instanceof Error ? e.message : "关机失败"))
                                                }
                                            >
                                                立即关机
                                            </Button>
                                        </>
                                    )}
                                </div>
                            )}
                        </div>
                    );
                })}
            </div>

            <div className="flex justify-end border-t border-stone-100 pt-2 dark:border-stone-800">
                <Button
                    size="small"
                    type="text"
                    icon={<Settings className="size-3.5" />}
                    onClick={() => {
                        setOpen(false);
                        openConfigDialog(false, "channels");
                    }}
                >
                    管理 LightCC 渠道
                </Button>
            </div>
        </div>
    );

    return (
        <Popover
            trigger="click"
            placement="bottomRight"
            open={open}
            onOpenChange={(next) => {
                setOpen(next);
                if (next && apiKey.trim()) {
                    void refreshAll().catch(() => undefined);
                }
            }}
            content={content}
        >
            <button
                type="button"
                className="flex h-8 items-center gap-1.5 rounded-md px-2 text-xs transition hover:bg-black/5 dark:hover:bg-white/10"
                style={{ color: theme.node.text }}
                title="LightCC 云算力状态（点击管理启停与充值）"
            >
                <span className="size-2 shrink-0 rounded-full" style={{ background: dotColor }} />
                <span className="max-w-[110px] truncate">{gpuSummary}</span>
                {balanceSummary && <span style={{ color: theme.node.muted }}>{balanceSummary}</span>}
            </button>
        </Popover>
    );
}
