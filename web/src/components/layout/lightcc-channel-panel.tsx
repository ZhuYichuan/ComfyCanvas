import { App, Button, Collapse, Dropdown, Image, Input, Modal, Select, Spin, Tag } from "antd";
import {
    AlertCircle,
    Clock,
    Cloud,
    ExternalLink,
    KeyRound,
    Link2,
    Play,
    Plus,
    PowerOff,
    RefreshCw,
    Trash2,
    Wallet,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import {
    fetchLightccAvailableGpus,
    fetchLightccGpuPrice,
    fetchLightccImageInfo,
    fetchLightccImages,
    getLightccStatusLabel,
    isLightccTransitionalStatus,
    LIGHTCC_API_KEY_GUIDE_URL,
    LIGHTCC_BILLING_LABELS,
    LIGHTCC_OFFICIAL_IMAGE_ID,
    type LightccApplication,
    type LightccAvailableGpu,
    type LightccBillingMode,
    type LightccGpuPrice,
    type LightccImageInfo,
} from "@/services/api/lightcc";
import { useConfigStore } from "@/stores/use-config-store";
import { useLightccStore } from "@/stores/use-lightcc-store";

const AUTO_STOP_OPTIONS = [
    { label: "1 小时后关机", value: 1 },
    { label: "2 小时后关机（推荐）", value: 2 },
    { label: "4 小时后关机", value: 4 },
    { label: "不设置定时", value: 0 },
];

function statusTagColor(status?: string | null): string {
    if (status === "1") return "success";
    if (status === "2") return "default";
    if (status === "6" || status === "7") return "error";
    if (isLightccTransitionalStatus(status)) return "processing";
    return "warning";
}

function CreateLightccInstanceModal({ open, onClose }: { open: boolean; onClose: () => void }) {
    const { message } = App.useApp();
    const apiKey = useLightccStore((s) => s.apiKey);
    const balance = useLightccStore((s) => s.balance);
    const refreshBalance = useLightccStore((s) => s.refreshBalance);
    const setRechargeModalOpen = useLightccStore((s) => s.setRechargeModalOpen);
    const createAndBindInstance = useLightccStore((s) => s.createAndBindInstance);

    const [loadingMeta, setLoadingMeta] = useState(false);
    const [creating, setCreating] = useState(false);
    const [imageInfo, setImageInfo] = useState<LightccImageInfo | null>(null);
    const [allImages, setAllImages] = useState<LightccImageInfo[]>([]);
    const [selectedImageId, setSelectedImageId] = useState<number>(LIGHTCC_OFFICIAL_IMAGE_ID);
    const [gpus, setGpus] = useState<LightccAvailableGpu[]>([]);
    const [selectedGpu, setSelectedGpu] = useState<string>("");
    const [billingMode, setBillingMode] = useState<LightccBillingMode>("0");
    const [autoStopHours, setAutoStopHours] = useState<number>(2);
    const [price, setPrice] = useState<LightccGpuPrice | null>(null);
    const [loadingPrice, setLoadingPrice] = useState(false);

    useEffect(() => {
        if (!open || !apiKey.trim()) return;
        let cancelled = false;
        setLoadingMeta(true);
        Promise.all([
            fetchLightccImageInfo(apiKey, selectedImageId).catch(() => null),
            fetchLightccAvailableGpus(apiKey, selectedImageId).catch(() => []),
            allImages.length === 0 ? fetchLightccImages(apiKey).catch(() => []) : Promise.resolve(allImages),
            refreshBalance().catch(() => null),
        ])
            .then(([info, gpuList, images]) => {
                if (cancelled) return;
                setImageInfo(info);
                setGpus(gpuList);
                if (images.length > 0) setAllImages(images);
                const firstAvail = gpuList.find((g) => g.available);
                setSelectedGpu(firstAvail ? `${firstAvail.gpu}::${firstAvail.gpuMemory}` : "");
            })
            .finally(() => {
                if (!cancelled) setLoadingMeta(false);
            });
        return () => {
            cancelled = true;
        };
    }, [open, apiKey, selectedImageId]);

    const currentGpuObj = useMemo(() => {
        if (!selectedGpu) return null;
        const [gpu, mem] = selectedGpu.split("::");
        return gpus.find((g) => g.gpu === gpu && g.gpuMemory === mem) || null;
    }, [gpus, selectedGpu]);

    useEffect(() => {
        if (!open || !apiKey.trim() || !currentGpuObj) {
            setPrice(null);
            return;
        }
        let cancelled = false;
        setLoadingPrice(true);
        fetchLightccGpuPrice(apiKey, {
            gpuModel: currentGpuObj.gpu,
            gpuCount: 1,
            billingMode,
            cycle: billingMode === "0" ? "0" : "1",
            videoMemory: `${currentGpuObj.gpuMemory}G`,
        })
            .then((res) => {
                if (!cancelled) setPrice(res);
            })
            .catch(() => {
                if (!cancelled) setPrice(null);
            })
            .finally(() => {
                if (!cancelled) setLoadingPrice(false);
            });
        return () => {
            cancelled = true;
        };
    }, [open, apiKey, currentGpuObj, billingMode]);

    const isArrears = balance !== null && balance.balance < 0;
    const availableFunds = balance ? balance.balance + balance.voucher : 0;
    const estimatedCost = price?.actualPrice ?? 0;
    const isInsufficient = Boolean(
        balance !== null &&
            (isArrears ||
                (estimatedCost > 0 && availableFunds < estimatedCost && balance.hashrateBalance <= 0) ||
                (availableFunds <= 0 && balance.hashrateBalance <= 0)),
    );
    const balanceWarning = isArrears
        ? `当前账户已欠费（余额 ¥${balance!.balance.toFixed(2)}），请先充值补足欠费后再创建实例。`
        : isInsufficient
          ? `当前可用余额与代金券（¥${availableFunds.toFixed(2)}）不足以支付预估费用（¥${estimatedCost.toFixed(2)}），请先充值。`
          : "";

    const handleCreate = async () => {
        if (isInsufficient) {
            message.warning(balanceWarning);
            return;
        }
        if (!currentGpuObj) {
            message.warning("请选择一个可用 GPU 型号");
            return;
        }
        const imageName = imageInfo?.fileDirectory || allImages.find((i) => i.id === selectedImageId)?.fileDirectory;
        if (!imageName) {
            message.error("未能获取镜像标签（fileDirectory），请刷新重试或切换镜像");
            return;
        }
        setCreating(true);
        try {
            await createAndBindInstance(
                {
                    imageName,
                    imageId: selectedImageId,
                    gpuModel: currentGpuObj.gpu,
                    numberOfGPUs: 1,
                    billingMethod: billingMode,
                    cycle: billingMode === "0" ? "0" : "1",
                    videoMemory: `${currentGpuObj.gpuMemory}G`,
                },
                billingMode === "0" ? autoStopHours : 0,
            );
            message.success("实例已提交创建并自动绑定为默认渠道，正在后台等待 ComfyUI 就绪");
            onClose();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "创建实例失败");
        } finally {
            setCreating(false);
        }
    };

    const availableGpus = gpus.filter((g) => g.available);

    return (
        <Modal
            open={open}
            title="一键创建 LightCC 算力实例"
            onCancel={onClose}
            okText={creating ? "创建中..." : "确认创建并自动绑定"}
            cancelText="取消"
            confirmLoading={creating}
            okButtonProps={{ disabled: !currentGpuObj || loadingMeta || isInsufficient }}
            onOk={() => void handleCreate()}
            width={540}
            destroyOnHidden
        >
            {loadingMeta ? (
                <div className="flex items-center justify-center py-10">
                    <Spin tip="正在拉取镜像与可用卡型..." />
                </div>
            ) : (
                <div className="space-y-4 pt-2">
                    <div className="rounded-lg border border-stone-200 px-3 py-2.5 text-xs dark:border-stone-800">
                        <div className="flex items-center justify-between gap-2">
                            <span className="font-medium">
                                {imageInfo?.title || (selectedImageId === LIGHTCC_OFFICIAL_IMAGE_ID ? "ComfyUI 无限画布官方镜像" : `镜像 #${selectedImageId}`)}
                            </span>
                            {selectedImageId === LIGHTCC_OFFICIAL_IMAGE_ID && <Tag color="blue">官方预装镜像</Tag>}
                        </div>
                        <div className="mt-1 text-stone-500">镜像 ID：{selectedImageId} · 自动装配云端默认工作流</div>
                    </div>

                    {allImages.length > 0 && (
                        <Collapse
                            size="small"
                            ghost
                            items={[
                                {
                                    key: "switch-image",
                                    label: <span className="text-xs text-stone-500">切换其他镜像（可选）</span>,
                                    styles: { header: { padding: "4px 0" }, body: { padding: "4px 0 0" } },
                                    children: (
                                        <Select
                                            className="w-full"
                                            showSearch
                                            optionFilterProp="label"
                                            value={selectedImageId}
                                            onChange={(val) => setSelectedImageId(val)}
                                            options={[
                                                ...(allImages.some((i) => i.id === LIGHTCC_OFFICIAL_IMAGE_ID)
                                                    ? []
                                                    : [{ label: `官方预装镜像 (#${LIGHTCC_OFFICIAL_IMAGE_ID})`, value: LIGHTCC_OFFICIAL_IMAGE_ID }]),
                                                ...allImages.map((img) => ({
                                                    label: `${img.title} (#${img.id})`,
                                                    value: img.id,
                                                })),
                                            ]}
                                        />
                                    ),
                                },
                            ]}
                        />
                    )}

                    <div>
                        <div className="mb-2 text-xs font-medium text-stone-600 dark:text-stone-400">选择可用 GPU 卡型</div>
                        {availableGpus.length === 0 ? (
                            <div className="rounded-md border border-amber-200 bg-amber-50/60 px-3 py-2 text-xs text-amber-700 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-300">
                                当前镜像暂无可用空卡，请稍后刷新或切换其他镜像。
                            </div>
                        ) : (
                            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                                {availableGpus.map((item) => {
                                    const key = `${item.gpu}::${item.gpuMemory}`;
                                    const isSelected = selectedGpu === key;
                                    return (
                                        <button
                                            key={key}
                                            type="button"
                                            onClick={() => setSelectedGpu(key)}
                                            className={`rounded-lg border px-3 py-2 text-left transition ${
                                                isSelected
                                                    ? "border-blue-500 bg-blue-50/70 text-blue-700 ring-1 ring-blue-500/40 dark:bg-blue-950/40 dark:text-blue-300"
                                                    : "border-stone-200 hover:border-stone-400 dark:border-stone-700 dark:hover:border-stone-500"
                                            }`}
                                        >
                                            <div className="flex items-center justify-between gap-2 text-xs">
                                                <span className="truncate font-medium">{item.gpu}</span>
                                                <span className="shrink-0 rounded bg-black/5 px-1.5 py-0.5 text-[11px] text-stone-500 dark:bg-white/10 dark:text-stone-400">
                                                    {item.gpuMemory}G
                                                </span>
                                            </div>
                                        </button>
                                    );
                                })}
                            </div>
                        )}
                    </div>

                    <div className="grid grid-cols-2 gap-3">
                        <div>
                            <div className="mb-1.5 text-xs font-medium text-stone-600 dark:text-stone-400">计费方式</div>
                            <Select
                                className="w-full"
                                value={billingMode}
                                onChange={(v) => setBillingMode(v)}
                                options={[
                                    { label: LIGHTCC_BILLING_LABELS["0"], value: "0" },
                                    { label: `${LIGHTCC_BILLING_LABELS["1"]}（1天）`, value: "1" },
                                    { label: `${LIGHTCC_BILLING_LABELS["2"]}（1周）`, value: "2" },
                                    { label: `${LIGHTCC_BILLING_LABELS["3"]}（1月）`, value: "3" },
                                ]}
                            />
                        </div>
                        <div>
                            <div className="mb-1.5 text-xs font-medium text-stone-600 dark:text-stone-400">服务端定时关机</div>
                            <Select
                                className="w-full"
                                disabled={billingMode !== "0"}
                                value={billingMode === "0" ? autoStopHours : 0}
                                onChange={(v) => setAutoStopHours(v)}
                                options={AUTO_STOP_OPTIONS}
                            />
                        </div>
                    </div>

                    <div className="space-y-2 rounded-lg bg-stone-50 px-3 py-2.5 text-xs dark:bg-stone-900/50">
                        <div className="flex items-center justify-between">
                            <span className="text-stone-500">预估单价</span>
                            {loadingPrice ? (
                                <Spin size="small" />
                            ) : price ? (
                                <span>
                                    <strong className="text-sm font-semibold">¥{price.actualPrice.toFixed(2)}</strong>
                                    <span className="text-stone-500"> / {billingMode === "0" ? "小时" : LIGHTCC_BILLING_LABELS[billingMode]}</span>
                                    {price.originalPrice > price.actualPrice && (
                                        <span className="ml-1.5 text-stone-400 line-through">¥{price.originalPrice.toFixed(2)}</span>
                                    )}
                                </span>
                            ) : (
                                <span className="text-stone-400">选择卡型后显示</span>
                            )}
                        </div>
                        {balance !== null && (
                            <div className="flex items-center justify-between border-t border-stone-200/70 pt-2 dark:border-stone-800">
                                <span className="text-stone-500">当前账户余额</span>
                                <span className="flex items-center gap-2">
                                    <strong className={isArrears ? "text-red-500" : isInsufficient ? "text-amber-500" : "font-semibold"}>
                                        ¥{balance.balance.toFixed(2)}
                                    </strong>
                                    {balance.voucher > 0 && <span className="text-stone-500">（代金券 ¥{balance.voucher.toFixed(2)}）</span>}
                                </span>
                            </div>
                        )}
                    </div>

                    {isInsufficient && (
                        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-red-200 bg-red-50/70 px-3 py-2 text-xs text-red-700 dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-300">
                            <div className="flex min-w-0 flex-1 items-start gap-1.5">
                                <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
                                <span>{balanceWarning}</span>
                            </div>
                            <Button size="small" type="primary" icon={<Wallet className="size-3.5" />} onClick={() => setRechargeModalOpen(true)}>
                                立即充值
                            </Button>
                        </div>
                    )}
                </div>
            )}
        </Modal>
    );
}

export function LightccChannelPanel() {
    const { message, modal } = App.useApp();
    const apiKey = useLightccStore((s) => s.apiKey);
    const balance = useLightccStore((s) => s.balance);
    const applications = useLightccStore((s) => s.applications);
    const loading = useLightccStore((s) => s.loading);
    const busyAppIds = useLightccStore((s) => s.busyAppIds);
    const verifyAndSaveApiKey = useLightccStore((s) => s.verifyAndSaveApiKey);
    const clearApiKey = useLightccStore((s) => s.clearApiKey);
    const refreshAll = useLightccStore((s) => s.refreshAll);
    const bindInstance = useLightccStore((s) => s.bindInstance);
    const startInstance = useLightccStore((s) => s.startInstance);
    const stopInstance = useLightccStore((s) => s.stopInstance);
    const destroyInstance = useLightccStore((s) => s.destroyInstance);
    const scheduleTimedStop = useLightccStore((s) => s.scheduleTimedStop);
    const clearTimedStop = useLightccStore((s) => s.clearTimedStop);
    const setRechargeModalOpen = useLightccStore((s) => s.setRechargeModalOpen);

    const channels = useConfigStore((s) => s.config.channels);
    const [keyInput, setKeyInput] = useState("");
    const [createModalOpen, setCreateModalOpen] = useState(false);

    const boundAppMap = useMemo(() => {
        const map = new Map<string, string>();
        for (const ch of channels) {
            if (ch.cloudProvider?.provider === "lightcc" && ch.cloudProvider.appId) {
                map.set(ch.cloudProvider.appId, ch.id);
            }
        }
        return map;
    }, [channels]);

    useEffect(() => {
        if (apiKey.trim()) {
            void refreshAll().catch(() => undefined);
        }
    }, [apiKey]);

    const handleConnectKey = async () => {
        try {
            await verifyAndSaveApiKey(keyInput);
            setKeyInput("");
            message.success("LightCC 账号已连接，余额与实例已同步");
        } catch (error) {
            message.error(error instanceof Error ? error.message : "连接 LightCC 失败");
        }
    };

    const handleClearKey = () => {
        modal.confirm({
            title: "清除 LightCC API 密钥？",
            content: "仅清除本地保存的 LightCC 密钥与账户缓存；已绑定的受管渠道和自定义工作流会保留，云端实例不受影响。",
            okText: "确认清除",
            cancelText: "取消",
            onOk: () => {
                clearApiKey();
                message.success("已清除 LightCC 密钥");
            },
        });
    };

    const handleBind = async (app: LightccApplication) => {
        try {
            const { comfyuiReady } = await bindInstance(app, { setAsDefault: true });
            message.success(
                comfyuiReady
                    ? "已自动绑定为默认渠道，ComfyUI 已就绪"
                    : "已绑定为默认渠道，等待实例或 ComfyUI 就绪后将自动同步地址",
            );
        } catch (error) {
            message.error(error instanceof Error ? error.message : "绑定实例失败");
        }
    };

    const handleStart = async (app: LightccApplication, hours: number) => {
        try {
            await startInstance(app.aId, hours > 0 ? hours : null);
            message.success(
                hours > 0
                    ? `已发起开机并设置 ${hours} 小时后自动关机，就绪后自动同步地址`
                    : "已发起开机，就绪后自动同步地址",
            );
        } catch (error) {
            message.error(error instanceof Error ? error.message : "开机失败");
        }
    };

    const handleStop = async (app: LightccApplication) => {
        try {
            await stopInstance(app.aId);
            message.success("已发送关机指令");
        } catch (error) {
            message.error(error instanceof Error ? error.message : "关机失败");
        }
    };

    const handleDestroy = (app: LightccApplication) => {
        modal.confirm({
            title: "确认永久销毁该云端实例？",
            content: `将永久删除 LightCC 实例「${app.aApplicationName || app.gpuModel || app.aId}」及其云端磁盘数据，此操作不可恢复。`,
            okText: "确认销毁",
            okButtonProps: { danger: true },
            cancelText: "取消",
            onOk: async () => {
                try {
                    await destroyInstance(app.aId);
                    message.success("云端实例已销毁，对应受管渠道已自动移除");
                } catch (error) {
                    message.error(error instanceof Error ? error.message : "销毁实例失败");
                }
            },
        });
    };

    return (
        <div className="mb-4 rounded-lg border border-stone-200 p-4 dark:border-stone-800">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                    <Cloud className="size-4 text-blue-500" />
                    <span className="text-sm font-semibold">LightCC 云算力（自动绑定与充值）</span>
                    {apiKey ? <Tag color="success">已连接</Tag> : <Tag>未连接</Tag>}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                    {apiKey ? (
                        <>
                            <Button size="small" icon={<Wallet className="size-3.5" />} onClick={() => setRechargeModalOpen(true)}>
                                充值
                            </Button>
                            <Button size="small" type="primary" icon={<Plus className="size-3.5" />} onClick={() => setCreateModalOpen(true)}>
                                创建实例
                            </Button>
                            <Button
                                size="small"
                                icon={<RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} />}
                                onClick={() => {
                                    const beforeManaged = useConfigStore
                                        .getState()
                                        .config.channels.filter((c) => c.cloudProvider?.provider === "lightcc");
                                    void refreshAll()
                                        .then(() => {
                                            const afterIds = new Set(useConfigStore.getState().config.channels.map((c) => c.id));
                                            const removed = beforeManaged.filter((c) => !afterIds.has(c.id));
                                            if (removed.length > 0) {
                                                message.info(`已自动移除 ${removed.length} 个已销毁实例对应的渠道`);
                                            }
                                        })
                                        .catch((e) => message.error(e instanceof Error ? e.message : "刷新失败"));
                                }}
                                loading={loading}
                            >
                                刷新
                            </Button>
                            <Button size="small" type="text" danger onClick={handleClearKey}>
                                清除密钥
                            </Button>
                        </>
                    ) : (
                        <a
                            href={LIGHTCC_API_KEY_GUIDE_URL}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 text-xs text-blue-500 hover:underline"
                        >
                            <span>新人送 3 元体验券 · 充 50 送 10 元（邀请注册）</span>
                            <ExternalLink className="size-3" />
                        </a>
                    )}
                </div>
            </div>

            {!apiKey ? (
                <div className="mt-3 space-y-2.5">
                    <div className="text-xs text-stone-500">
                        输入你的 LightCC API 密钥（仅保存在当前浏览器本地，直连 LightCC 平台），即可在系统内自动绑定 ComfyUI 机器、一键启停与扫码充值。
                        <a href={LIGHTCC_API_KEY_GUIDE_URL} target="_blank" rel="noreferrer" className="ml-1 inline-flex items-center gap-0.5 text-blue-500 hover:underline">
                            <span>前往 API 开放平台获取密钥（未登录会自动跳转登录）</span>
                            <ExternalLink className="size-3" />
                        </a>
                    </div>
                    <div className="flex gap-2">
                        <Input.Password
                            prefix={<KeyRound className="size-3.5 text-stone-400" />}
                            placeholder="粘贴 LightCC X-Api-Key"
                            value={keyInput}
                            onChange={(e) => setKeyInput(e.target.value)}
                            onPressEnter={() => void handleConnectKey()}
                        />
                        <Button type="primary" loading={loading} onClick={() => void handleConnectKey()}>
                            验证并连接
                        </Button>
                    </div>
                    <Collapse
                        ghost
                        size="small"
                        items={[
                            {
                                key: "api-key-guide",
                                label: <span className="text-xs text-stone-500">不知道在哪里复制密钥？点击查看引导截图</span>,
                                children: (
                                    <div className="space-y-2 pt-1 text-xs text-stone-500">
                                        <div>在左侧导航进入「API开放平台」，点击页面中间 apiKey 右侧的复制图标即可（如下图示例）：</div>
                                        <div className="max-w-md overflow-hidden rounded-md border border-stone-200 dark:border-stone-800">
                                            <Image src="/images/guide/lightcc-api-key.png" alt="LightCC API 开放平台获取密钥位置示例" />
                                        </div>
                                    </div>
                                ),
                            },
                        ]}
                    />
                </div>
            ) : (
                <div className="mt-3 space-y-3">
                    {balance && (
                        <div className="flex flex-wrap items-center gap-4 rounded-md bg-stone-50 px-3 py-2 text-xs dark:bg-stone-900/40">
                            <span className="inline-flex items-center gap-1.5">
                                可用余额：
                                <strong className={`text-sm font-semibold ${balance.balance < 0 ? "text-red-500" : ""}`}>
                                    ¥{balance.balance.toFixed(2)}
                                </strong>
                                {balance.balance < 0 && <Tag color="error" className="m-0 text-[11px]">已欠费</Tag>}
                            </span>
                            <span className="text-stone-500">代金券：¥{balance.voucher.toFixed(2)}</span>
                            <span className="text-stone-500">算力点：{balance.hashrateBalance}</span>
                        </div>
                    )}

                    {applications.length === 0 ? (
                        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-dashed border-stone-200 px-3 py-3 text-xs text-stone-500 dark:border-stone-800">
                            <span>当前账号下暂无 LightCC 实例，可直接使用官方预装镜像一键创建并自动绑定。</span>
                            <Button size="small" type="primary" icon={<Plus className="size-3.5" />} onClick={() => setCreateModalOpen(true)}>
                                一键创建官方镜像实例
                            </Button>
                        </div>
                    ) : (
                        <div className="space-y-2">
                            {applications.map((app) => {
                                const isBound = boundAppMap.has(app.aId);
                                const isBusy = Boolean(busyAppIds[app.aId]);
                                const isRunning = app.aStatus === "1";
                                const isStopped = app.aStatus === "2";
                                const isOfficial = app.aImageId === LIGHTCC_OFFICIAL_IMAGE_ID;

                                return (
                                    <div
                                        key={app.aId}
                                        className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-stone-200 px-3 py-2.5 dark:border-stone-800"
                                    >
                                        <div className="min-w-0 space-y-0.5">
                                            <div className="flex flex-wrap items-center gap-1.5">
                                                <span className="text-xs font-semibold">
                                                    {app.aApplicationName || `${app.gpuModel || "GPU"} ×${app.aGpuNumbers || 1}`}
                                                </span>
                                                <Tag color={statusTagColor(app.aStatus)}>{getLightccStatusLabel(app.aStatus)}</Tag>
                                                {isOfficial && <Tag color="blue">官方镜像</Tag>}
                                                {isBound && <Tag color="cyan">已绑定渠道</Tag>}
                                            </div>
                                            <div className="flex flex-wrap items-center gap-2 text-[11px] text-stone-500">
                                                <span>
                                                    {app.gpuModel || "GPU"} ×{app.aGpuNumbers || 1}
                                                </span>
                                                {app.sRentalPrice !== undefined && <span>¥{app.sRentalPrice}/h</span>}
                                                {app.imageTitle && <span className="truncate">{app.imageTitle}</span>}
                                                {app.timedStopAt && (
                                                    <span className="inline-flex items-center gap-1 text-amber-600 dark:text-amber-400">
                                                        <Clock className="size-3" />
                                                        定时关机 {app.timedStopAt.slice(5, 16)}
                                                    </span>
                                                )}
                                            </div>
                                        </div>

                                        <div className="flex flex-wrap items-center gap-1.5">
                                            <Button
                                                size="small"
                                                type={isBound ? "default" : "primary"}
                                                icon={<Link2 className="size-3.5" />}
                                                loading={isBusy}
                                                onClick={() => void handleBind(app)}
                                            >
                                                {isBound ? "同步地址" : "自动绑定"}
                                            </Button>

                                            {isStopped && (
                                                <Dropdown
                                                    menu={{
                                                        items: [
                                                            { key: "2", label: "开机并 2 小时后自动关机（推荐）", onClick: () => void handleStart(app, 2) },
                                                            { key: "1", label: "开机并 1 小时后自动关机", onClick: () => void handleStart(app, 1) },
                                                            { key: "4", label: "开机并 4 小时后自动关机", onClick: () => void handleStart(app, 4) },
                                                            { key: "0", label: "开机（不设置定时关机）", onClick: () => void handleStart(app, 0) },
                                                        ],
                                                    }}
                                                >
                                                    <Button size="small" icon={<Play className="size-3.5" />} loading={isBusy}>
                                                        开机
                                                    </Button>
                                                </Dropdown>
                                            )}

                                            {isRunning && (
                                                <>
                                                    <Dropdown
                                                        menu={{
                                                            items: [
                                                                {
                                                                    key: "1h",
                                                                    label: "1 小时后定时关机",
                                                                    onClick: () =>
                                                                        void scheduleTimedStop(app.aId, 1)
                                                                            .then((t) => message.success(`已设定定时关机：${t}`))
                                                                            .catch((e) => message.error(e instanceof Error ? e.message : "设置失败")),
                                                                },
                                                                {
                                                                    key: "2h",
                                                                    label: "2 小时后定时关机",
                                                                    onClick: () =>
                                                                        void scheduleTimedStop(app.aId, 2)
                                                                            .then((t) => message.success(`已设定定时关机：${t}`))
                                                                            .catch((e) => message.error(e instanceof Error ? e.message : "设置失败")),
                                                                },
                                                                {
                                                                    key: "4h",
                                                                    label: "4 小时后定时关机",
                                                                    onClick: () =>
                                                                        void scheduleTimedStop(app.aId, 4)
                                                                            .then((t) => message.success(`已设定定时关机：${t}`))
                                                                            .catch((e) => message.error(e instanceof Error ? e.message : "设置失败")),
                                                                },
                                                                ...(app.timedStopAt
                                                                    ? [
                                                                          {
                                                                              key: "cancel",
                                                                              label: "取消定时关机",
                                                                              onClick: () =>
                                                                                  void clearTimedStop(app.aId)
                                                                                      .then(() => message.success("已取消定时关机"))
                                                                                      .catch((e) => message.error(e instanceof Error ? e.message : "取消失败")),
                                                                          },
                                                                      ]
                                                                    : []),
                                                            ],
                                                        }}
                                                    >
                                                        <Button size="small" icon={<Clock className="size-3.5" />} loading={isBusy}>
                                                            定时
                                                        </Button>
                                                    </Dropdown>
                                                    <Button size="small" icon={<PowerOff className="size-3.5" />} loading={isBusy} onClick={() => void handleStop(app)}>
                                                        关机
                                                    </Button>
                                                </>
                                            )}

                                            <Button
                                                size="small"
                                                danger
                                                type="text"
                                                icon={<Trash2 className="size-3.5" />}
                                                loading={isBusy}
                                                title="销毁云端实例"
                                                onClick={() => handleDestroy(app)}
                                            />
                                        </div>
                                    </div>
                                );
                            })}
                        </div>
                    )}
                </div>
            )}

            <CreateLightccInstanceModal open={createModalOpen} onClose={() => setCreateModalOpen(false)} />
        </div>
    );
}
