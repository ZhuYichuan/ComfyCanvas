import { App, Button, Collapse, Image, Input, Modal, Tag } from "antd";
import {
    AlertCircle,
    ArrowRight,
    CheckCircle2,
    Cloud,
    ExternalLink,
    Gift,
    HardDrive,
    KeyRound,
    Link2,
    Sparkles,
    Wallet,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { checkComfyuiConnection } from "@/services/api/comfyui";
import { LIGHTCC_API_KEY_GUIDE_URL, LIGHTCC_OFFICIAL_IMAGE_URL } from "@/services/api/lightcc";
import { useConfigStore } from "@/stores/use-config-store";
import { isLightccManagedChannel, useLightccStore } from "@/stores/use-lightcc-store";
import { useOnboardingTourStore } from "@/stores/use-onboarding-tour-store";
import {
    AUTODL_CHANNEL_ID,
    AUTODL_IMAGE_URL,
    normalizeComfyChannelUrl,
    upsertAutoDlChannel,
    type CloudProviderId,
    type GuideMode,
} from "../guide-onboarding";

export function GuideOnboardingModal({
    open,
    onSelect,
    onClose,
}: {
    open: boolean;
    onSelect: (mode: GuideMode) => void;
    onClose: () => void;
}) {
    return (
        <Modal
            open={open}
            title="欢迎使用 Infinite Canvas · 选择你的算力方式"
            onCancel={onClose}
            footer={null}
            width={680}
            centered
            destroyOnHidden
        >
            <p className="mb-4 text-xs leading-5 text-stone-500">
                请选择你打算如何运行 ComfyUI 生成模型；之后仍可随时在页面顶部切换模式或重新打开此引导。
            </p>
            <div className="grid gap-4 sm:grid-cols-2">
                <button
                    type="button"
                    onClick={() => onSelect("cloud")}
                    className="group flex flex-col justify-between rounded-xl border-2 border-blue-500/70 bg-blue-50/40 p-4 text-left transition hover:border-blue-600 hover:bg-blue-50/80 dark:border-blue-500/60 dark:bg-blue-950/20 dark:hover:bg-blue-950/35"
                >
                    <div>
                        <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-2 font-semibold text-stone-950 dark:text-stone-100">
                                <Cloud className="size-4 text-blue-500" />
                                <span>云端镜像（免配置）</span>
                            </div>
                            <Tag color="blue" className="m-0 text-[11px]">
                                推荐新手 / 无独显
                            </Tag>
                        </div>
                        <ul className="mt-3 space-y-1.5 text-xs leading-5 text-stone-600 dark:text-stone-300">
                            <li>• 官方预装 ComfyUI + 全部核心插件与模型</li>
                            <li>• 内置 LightCC 自动绑定、启停与扫码充值（新人送 3 元体验券 / 充 50 送 10 元）</li>
                            <li>• 同时支持 AutoDL 官方镜像 3 步接入</li>
                        </ul>
                    </div>
                    <div className="mt-4 inline-flex items-center gap-1.5 text-xs font-semibold text-blue-600 group-hover:translate-x-0.5 dark:text-blue-400">
                        <span>选择云端镜像</span>
                        <ArrowRight className="size-3.5" />
                    </div>
                </button>

                <button
                    type="button"
                    onClick={() => onSelect("local")}
                    className="group flex flex-col justify-between rounded-xl border border-stone-200 bg-card p-4 text-left transition hover:border-stone-400 dark:border-stone-800 dark:hover:border-stone-600"
                >
                    <div>
                        <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-2 font-semibold text-stone-950 dark:text-stone-100">
                                <HardDrive className="size-4 text-stone-600 dark:text-stone-300" />
                                <span>本地配置（自建 ComfyUI）</span>
                            </div>
                            <Tag className="m-0 text-[11px]">已有独显 / 进阶</Tag>
                        </div>
                        <ul className="mt-3 space-y-1.5 text-xs leading-5 text-stone-600 dark:text-stone-300">
                            <li>• 浏览器直连本机 8188 端口，零算力成本</li>
                            <li>• 提供 6 大核心扩展插件一键克隆命令</li>
                            <li>• 打包下载 9 大能力官方工作流与模型清单</li>
                        </ul>
                    </div>
                    <div className="mt-4 inline-flex items-center gap-1.5 text-xs font-semibold text-stone-700 group-hover:translate-x-0.5 dark:text-stone-200">
                        <span>选择本地配置</span>
                        <ArrowRight className="size-3.5" />
                    </div>
                </button>
            </div>
        </Modal>
    );
}

export function CloudMirrorGuide({
    initialProvider = "lightcc",
    onEnterCanvas,
}: {
    initialProvider?: CloudProviderId;
    onEnterCanvas: () => void;
}) {
    const { message } = App.useApp();
    const channels = useConfigStore((s) => s.config.channels);
    const openConfigDialog = useConfigStore((s) => s.openConfigDialog);

    const lightccApiKey = useLightccStore((s) => s.apiKey);
    const lightccBalance = useLightccStore((s) => s.balance);
    const setRechargeModalOpen = useLightccStore((s) => s.setRechargeModalOpen);

    const [provider, setProvider] = useState<CloudProviderId>(initialProvider);

    useEffect(() => {
        setProvider(initialProvider);
    }, [initialProvider]);

    const lightccChannels = useMemo(
        () => channels.filter((c) => isLightccManagedChannel(c)),
        [channels],
    );
    const hasReadyLightccChannel = lightccChannels.some((c) => Boolean((c.comfyuiProxyUrl || c.baseUrl || "").trim()));

    const existingAutoDlChannel = useMemo(
        () => channels.find((c) => c.id === AUTODL_CHANNEL_ID || /autodl/i.test(c.name || "")),
        [channels],
    );

    const [autodlUrl, setAutodlUrl] = useState(
        () => existingAutoDlChannel?.comfyuiProxyUrl || existingAutoDlChannel?.baseUrl || "",
    );
    const [savingAutoDl, setSavingAutoDl] = useState(false);
    const [autodlProbeFailed, setAutodlProbeFailed] = useState<string | null>(null);
    const [autodlSavedReady, setAutodlSavedReady] = useState(false);

    useEffect(() => {
        const storedUrl = existingAutoDlChannel?.comfyuiProxyUrl || existingAutoDlChannel?.baseUrl || "";
        if (storedUrl && !autodlUrl) {
            setAutodlUrl(storedUrl);
        }
    }, [existingAutoDlChannel]);

    const handleTestAndSaveAutoDl = async () => {
        let normalized: string;
        try {
            normalized = normalizeComfyChannelUrl(autodlUrl);
        } catch (err) {
            message.warning(err instanceof Error ? err.message : "请输入有效的地址");
            return;
        }
        setSavingAutoDl(true);
        setAutodlProbeFailed(null);
        setAutodlSavedReady(false);
        try {
            const probe = await checkComfyuiConnection(normalized);
            if (!probe.ok) {
                setAutodlProbeFailed(probe.error || "未能连通 ComfyUI，请确认实例已开机且 URL 完整");
                return;
            }
            upsertAutoDlChannel(normalized);
            setAutodlSavedReady(true);
            message.success("AutoDL 连通测试通过，已自动保存并设为默认渠道");
        } finally {
            setSavingAutoDl(false);
        }
    };

    const handleForceSaveAutoDl = () => {
        try {
            upsertAutoDlChannel(autodlUrl);
            setAutodlProbeFailed(null);
            setAutodlSavedReady(true);
            message.success("已保存 AutoDL 渠道并设为默认，待实例就绪后即可在画布使用");
        } catch (err) {
            message.warning(err instanceof Error ? err.message : "保存失败");
        }
    };

    return (
        <div className="mb-10 space-y-8">
            {/* 云服务商选择卡片 */}
            <div>
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                    <h2 className="flex items-center gap-2 text-lg font-bold text-stone-950 dark:text-stone-100">
                        <Cloud className="size-5 text-blue-500" />
                        <span>选择云端镜像服务商</span>
                    </h2>
                    <span className="text-xs text-stone-500">两家均提供官方预装镜像（含插件与常用模型），开机即可直连</span>
                </div>

                <div className="grid gap-4 md:grid-cols-2">
                    <button
                        type="button"
                        data-tour="guide-lightcc-card"
                        onClick={() => setProvider("lightcc")}
                        className={`rounded-xl border p-4 text-left transition ${
                            provider === "lightcc"
                                ? "border-blue-500 bg-blue-50/40 ring-1 ring-blue-500/40 dark:bg-blue-950/25"
                                : "border-stone-200 bg-card hover:border-stone-300 dark:border-stone-800 dark:hover:border-stone-700"
                        }`}
                    >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-2">
                                <span className="text-base font-bold text-stone-950 dark:text-stone-100">LightCC 光算云</span>
                                <Tag color="blue" className="m-0 text-[11px]">
                                    官方首选 · 系统内置自动绑定
                                </Tag>
                            </div>
                            {lightccApiKey.trim() ? (
                                <Tag color="success" className="m-0 text-[11px]">
                                    {lightccBalance ? `已连接 · ¥${lightccBalance.balance.toFixed(2)}` : "已连接"}
                                </Tag>
                            ) : (
                                <Tag color="orange" className="m-0 text-[11px]">
                                    新人送 3 元体验券 · 充 50 送 10 元
                                </Tag>
                            )}
                        </div>
                        <p className="mt-2 text-xs leading-5 text-stone-600 dark:text-stone-400">
                            接入 LightCC API Key 后，直接在系统内完成自动建机/绑机、定时关机防扣费、微信/支付宝扫码充值与地址自动同步，无需反复切换网页。
                        </p>
                    </button>

                    <button
                        type="button"
                        onClick={() => setProvider("autodl")}
                        className={`rounded-xl border p-4 text-left transition ${
                            provider === "autodl"
                                ? "border-blue-500 bg-blue-50/40 ring-1 ring-blue-500/40 dark:bg-blue-950/25"
                                : "border-stone-200 bg-card hover:border-stone-300 dark:border-stone-800 dark:hover:border-stone-700"
                        }`}
                    >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-2">
                                <span className="text-base font-bold text-stone-950 dark:text-stone-100">AutoDL 算力云</span>
                                <Tag className="m-0 text-[11px]">备选支持 · 官方预装镜像</Tag>
                            </div>
                            {existingAutoDlChannel?.baseUrl ? (
                                <Tag color="cyan" className="m-0 text-[11px]">
                                    已配置地址
                                </Tag>
                            ) : (
                                <Tag className="m-0 text-[11px]">3 步复制地址接入</Tag>
                            )}
                        </div>
                        <p className="mt-2 text-xs leading-5 text-stone-600 dark:text-stone-400">
                            卡型丰富、多卡稳定。在 AutoDL 控制台启动官方预装镜像后，复制 WebUI-6006 访问地址粘贴到下方即可测试保存为默认渠道。
                        </p>
                    </button>
                </div>
            </div>

            {/* 服务商具体接入步骤 */}
            {provider === "lightcc" ? (
                <div className="space-y-4 rounded-xl border border-stone-200 bg-card p-5 dark:border-stone-800">
                    <div>
                        <div className="flex items-center gap-2">
                            <Sparkles className="size-4 text-blue-500" />
                            <h3 className="text-base font-semibold">方式一：系统内 API Key 一键接入与充值（推荐）</h3>
                        </div>
                        <p className="mt-1 text-xs text-stone-500">
                            密钥仅保存在本地浏览器，直连 LightCC 官方接口，支持自动同步实例域名、2 小时定时关机保护与账户余额充值。
                        </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-300/80 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900 dark:border-amber-700/60 dark:bg-amber-950/35 dark:text-amber-200">
                        <Gift className="size-4 shrink-0 text-amber-600 dark:text-amber-400" />
                        <span className="font-semibold">
                            新人专属福利：通过下方邀请链接注册送 3 元体验券（免费体验 5090 1 小时）· 首充 50 送 10 元
                        </span>
                    </div>

                    <div className="space-y-4">
                        <div data-tour="guide-lightcc-key-steps" className="grid gap-4 md:grid-cols-2">
                            <div className="rounded-lg border border-stone-200 p-4 dark:border-stone-800">
                                <div className="mb-2 flex items-center gap-2 text-xs font-semibold text-stone-700 dark:text-stone-300">
                                    <span className="flex size-5 items-center justify-center rounded-full bg-stone-900 text-white dark:bg-stone-100 dark:text-stone-900">
                                        1
                                    </span>
                                    通过邀请链接注册 / 登录
                                </div>
                                <p className="text-xs leading-5 text-stone-500">
                                    点击下方专属邀请链接注册或登录 LightCC 账号，立享新人 3 元体验券（免费体验 5090 1 小时）与首充 50 送 10 元。
                                </p>
                                <div className="mt-3">
                                    <a
                                        href={LIGHTCC_OFFICIAL_IMAGE_URL}
                                        target="_blank"
                                        rel="noreferrer"
                                        className="inline-flex items-center gap-1 rounded-md bg-blue-600 px-3 py-1.5 text-xs font-medium !text-white transition hover:bg-blue-500"
                                    >
                                        <span>邀请链接注册 / 登录</span>
                                        <ExternalLink className="size-3" />
                                    </a>
                                </div>
                            </div>

                            <div className="rounded-lg border border-stone-200 p-4 dark:border-stone-800">
                                <div className="mb-2 flex items-center gap-2 text-xs font-semibold text-stone-700 dark:text-stone-300">
                                    <span className="flex size-5 items-center justify-center rounded-full bg-stone-900 text-white dark:bg-stone-100 dark:text-stone-900">
                                        2
                                    </span>
                                    打开 API 开放平台复制 Key
                                </div>
                                <p className="text-xs leading-5 text-stone-500">
                                    登录后点击打开「API 开放平台」（若未登录会自动跳转登录页，登录后自动回到该页），点击 <code className="font-mono">apiKey</code> 右侧复制按钮获取密钥。
                                </p>
                                <div className="mt-2.5">
                                    <a
                                        href={LIGHTCC_API_KEY_GUIDE_URL}
                                        target="_blank"
                                        rel="noreferrer"
                                        className="inline-flex items-center gap-1 rounded-md border border-stone-200 px-3 py-1.5 text-xs font-medium text-stone-700 transition hover:bg-stone-100 dark:border-stone-700 dark:text-stone-200 dark:hover:bg-stone-800"
                                    >
                                        <span>打开 API 开放平台复制 Key</span>
                                        <ExternalLink className="size-3" />
                                    </a>
                                </div>
                                <div className="mt-2.5 max-w-sm">
                                    <Image
                                        src="/images/guide/lightcc-api-key.png"
                                        alt="LightCC API 开放平台获取 apiKey 示例"
                                        className="rounded border border-stone-200 dark:border-stone-800"
                                    />
                                </div>
                            </div>
                        </div>

                        <div className="grid gap-4 md:grid-cols-2">
                            <div className="rounded-lg border border-stone-200 p-4 dark:border-stone-800">
                                <div className="mb-2 flex items-center gap-2 text-xs font-semibold text-stone-700 dark:text-stone-300">
                                    <span className="flex size-5 items-center justify-center rounded-full bg-stone-900 text-white dark:bg-stone-100 dark:text-stone-900">
                                        3
                                    </span>
                                    系统内自动绑机 / 建机
                                </div>
                                <p className="text-xs leading-5 text-stone-500">
                                    在「配置 → 渠道」填入 Key 后可一键用官方镜像（ID: 75064）选卡开机或绑定已有实例，默认开启 2 小时定时关机并支持微信/支付宝充值。
                                </p>
                            </div>

                            <div className="rounded-lg border border-stone-200 p-4 dark:border-stone-800">
                                <div className="mb-2 flex items-center gap-2 text-xs font-semibold text-stone-700 dark:text-stone-300">
                                    <span className="flex size-5 items-center justify-center rounded-full bg-stone-900 text-white dark:bg-stone-100 dark:text-stone-900">
                                        4
                                    </span>
                                    自动同步并进入画布
                                </div>
                                <p className="text-xs leading-5 text-stone-500">
                                    实例就绪后自动回写 ComfyUI 访问地址，画布顶部实时显示余额与一键关机入口，直接选模型开画。
                                </p>
                            </div>
                        </div>
                    </div>

                    {/* 实时状态与闭环操作条 */}
                    <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-stone-200/80 bg-stone-50 px-4 py-3 dark:border-stone-800 dark:bg-stone-900/40">
                        <div className="flex flex-wrap items-center gap-2 text-xs">
                            <KeyRound className="size-4 text-stone-500" />
                            {lightccApiKey.trim() ? (
                                <>
                                    <span className="font-medium text-emerald-600 dark:text-emerald-400">LightCC 账号已连接</span>
                                    {lightccBalance && <span className="text-stone-500">· 可用余额 ¥{lightccBalance.balance.toFixed(2)}</span>}
                                    <span className="text-stone-500">· 已绑定 {lightccChannels.length} 台受管渠道</span>
                                </>
                            ) : (
                                <span className="text-stone-600 dark:text-stone-400">尚未连接 LightCC API Key，点击右侧按钮前往渠道设置填入即可自动绑定。</span>
                            )}
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                            <Button
                                type="primary"
                                data-tour="guide-lightcc-open-config"
                                icon={<Link2 className="size-3.5" />}
                                onClick={() => {
                                    if (useOnboardingTourStore.getState().active) {
                                        useOnboardingTourStore.getState().finishTour();
                                    }
                                    openConfigDialog(false, "channels");
                                }}
                            >
                                打开 LightCC 渠道面板
                            </Button>
                            {lightccApiKey.trim() && (
                                <Button icon={<Wallet className="size-3.5" />} onClick={() => setRechargeModalOpen(true)}>
                                    账户充值
                                </Button>
                            )}
                            {hasReadyLightccChannel && (
                                <Button icon={<ArrowRight className="size-3.5" />} iconPlacement="end" onClick={onEnterCanvas}>
                                    立即进入画布创作
                                </Button>
                            )}
                        </div>
                    </div>

                    {/* 折叠兜底：手动复制地址 3 步 */}
                    <Collapse
                        ghost
                        size="small"
                        items={[
                            {
                                key: "manual-lightcc",
                                label: <span className="text-xs font-medium text-stone-500">方式二：不想使用 API Key？展开查看手动复制地址接入（图文 3 步）</span>,
                                children: (
                                    <Image.PreviewGroup>
                                        <div className="grid gap-4 pt-2 md:grid-cols-3">
                                            <div className="space-y-2 rounded-lg border border-stone-200 p-3 dark:border-stone-800">
                                                <div className="text-xs font-semibold">1. 在 LightCC 控制台开机并进入应用</div>
                                                <p className="text-xs text-stone-500">选择机器开机后，在「我的应用」点击「进入应用 →」。</p>
                                                <Image src="/images/guide/lightcc-1.png" alt="LightCC 开机并进入应用" className="rounded border border-stone-200 dark:border-stone-800" />
                                            </div>
                                            <div className="space-y-2 rounded-lg border border-stone-200 p-3 dark:border-stone-800">
                                                <div className="text-xs font-semibold">2. 复制浏览器顶部完整访问地址</div>
                                                <p className="text-xs text-stone-500">
                                                    复制形如 <code className="font-mono">https://xxx.lightcc.cloud</code> 的完整地址。
                                                </p>
                                                <Image src="/images/guide/lightcc-2.png" alt="复制 LightCC 浏览器地址" className="rounded border border-stone-200 dark:border-stone-800" />
                                            </div>
                                            <div className="space-y-2 rounded-lg border border-stone-200 p-3 dark:border-stone-800">
                                                <div className="text-xs font-semibold">3. 粘贴到画布渠道配置并保存</div>
                                                <p className="text-xs text-stone-500">打开「配置 → 渠道」新增或编辑 ComfyUI 渠道，粘贴地址测试通过即可。</p>
                                                <Image src="/images/guide/canvas-config-3.png" alt="画布配置 ComfyUI 渠道地址" className="rounded border border-stone-200 dark:border-stone-800" />
                                            </div>
                                        </div>
                                    </Image.PreviewGroup>
                                ),
                            },
                        ]}
                    />
                </div>
            ) : (
                <div className="space-y-4 rounded-xl border border-stone-200 bg-card p-5 dark:border-stone-800">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                        <div>
                            <h3 className="text-base font-semibold">AutoDL 官方镜像 3 步接入向导</h3>
                            <p className="mt-1 text-xs text-stone-500">
                                启动 AutoDL 官方预装镜像后，只需在第 3 步粘贴 WebUI-6006 地址即可一键探测并设为默认渠道。
                            </p>
                        </div>
                        <a
                            href={AUTODL_IMAGE_URL}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1.5 rounded-md border border-stone-200 bg-stone-50 px-3 py-1.5 text-xs font-medium text-stone-700 transition hover:bg-stone-100 dark:border-stone-700 dark:bg-stone-900 dark:text-stone-200"
                        >
                            <span>打开 AutoDL 官方镜像</span>
                            <ExternalLink className="size-3.5" />
                        </a>
                    </div>

                    <Image.PreviewGroup>
                        <div className="grid gap-4 md:grid-cols-3">
                            <div className="space-y-2 rounded-lg border border-stone-200 p-4 dark:border-stone-800">
                                <div className="text-xs font-semibold">1. 选择卡型开机并打开 WebUI-6006</div>
                                <p className="text-xs leading-5 text-stone-500">
                                    打开官方镜像选择 RTX 4090 / 5090D 开机，实例运行后点击「访问应用服务 → WebUI-6006」。
                                </p>
                                <Image src="/images/guide/autodl-1.png" alt="AutoDL 开机并点击 WebUI-6006" className="rounded border border-stone-200 dark:border-stone-800" />
                            </div>

                            <div className="space-y-2 rounded-lg border border-stone-200 p-4 dark:border-stone-800">
                                <div className="text-xs font-semibold">2. 复制浏览器地址栏完整 URL</div>
                                <p className="text-xs leading-5 text-stone-500">
                                    在新标签页进入 ComfyUI 后，复制形如 <code className="font-mono">https://u595231-xxxx.weste.seetacloud.com:8443</code> 的完整地址。
                                </p>
                                <Image src="/images/guide/autodl-2.png" alt="复制 AutoDL 浏览器地址" className="rounded border border-stone-200 dark:border-stone-800" />
                            </div>

                            <div className="flex flex-col justify-between space-y-3 rounded-lg border border-blue-200 bg-blue-50/30 p-4 dark:border-blue-900/50 dark:bg-blue-950/20">
                                <div className="space-y-2">
                                    <div className="text-xs font-semibold">3. 粘贴地址并一键保存为默认渠道</div>
                                    <p className="text-xs leading-5 text-stone-500">
                                        重启 AutoDL 更换新地址后，再次来此粘贴即可原地更新原 AutoDL 渠道并保留已有工作流。
                                    </p>
                                    <Input
                                        placeholder="https://u595231-xxxx.weste.seetacloud.com:8443"
                                        value={autodlUrl}
                                        onChange={(e) => {
                                            setAutodlUrl(e.target.value);
                                            setAutodlProbeFailed(null);
                                        }}
                                        onPressEnter={() => void handleTestAndSaveAutoDl()}
                                    />
                                </div>

                                <div className="space-y-2">
                                    <Button
                                        type="primary"
                                        block
                                        loading={savingAutoDl}
                                        onClick={() => void handleTestAndSaveAutoDl()}
                                    >
                                        测试连通并保存为默认渠道
                                    </Button>

                                    {autodlProbeFailed && (
                                        <div className="space-y-1.5 rounded-md border border-amber-200 bg-amber-50 p-2 text-xs text-amber-800 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-300">
                                            <div className="flex items-start gap-1.5">
                                                <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
                                                <span>{autodlProbeFailed}</span>
                                            </div>
                                            <Button size="small" onClick={handleForceSaveAutoDl}>
                                                仍然保存地址
                                            </Button>
                                        </div>
                                    )}

                                    {autodlSavedReady && (
                                        <Button
                                            block
                                            icon={<ArrowRight className="size-3.5" />}
                                            iconPlacement="end"
                                            onClick={onEnterCanvas}
                                        >
                                            立即进入画布创作
                                        </Button>
                                    )}
                                </div>
                            </div>
                        </div>
                    </Image.PreviewGroup>
                </div>
            )}

            {/* 云端镜像专属 FAQ */}
            <div>
                <h3 className="mb-3 flex items-center gap-2 text-base font-bold text-stone-950 dark:text-stone-100">
                    <CheckCircle2 className="size-4 text-emerald-600 dark:text-emerald-400" />
                    <span>云端镜像常见问题</span>
                </h3>
                <div className="grid gap-4 md:grid-cols-2">
                    <div className="rounded-lg border border-stone-200 p-4 dark:border-stone-800">
                        <div className="text-sm font-semibold">1. 实例显示「运行中」但测试连接失败？</div>
                        <p className="mt-1.5 text-xs leading-5 text-stone-500">
                            云端容器开机后启动 ComfyUI 及加载环境通常需要 20~90 秒，请稍候片刻再探测；LightCC 受管渠道会自动轮询直到 ComfyUI 就绪。
                        </p>
                    </div>
                    <div className="rounded-lg border border-stone-200 p-4 dark:border-stone-800">
                        <div className="text-sm font-semibold">2. 如何防止画完图忘记关机持续扣费？</div>
                        <p className="mt-1.5 text-xs leading-5 text-stone-500">
                            LightCC 开机与建机默认附带 2 小时服务端定时关机（关闭网页也会按时关机），画布顶部也有状态与一键关机按钮；AutoDL 请务必在使用后回控制台关机。
                        </p>
                    </div>
                    <div className="rounded-lg border border-stone-200 p-4 dark:border-stone-800">
                        <div className="text-sm font-semibold">3. 实例关机重启后域名或地址变了怎么办？</div>
                        <p className="mt-1.5 text-xs leading-5 text-stone-500">
                            LightCC 受管渠道会在开机或刷新时自动同步最新地址；AutoDL 重启后只需回到本页第 3 步粘贴新地址保存，系统会幂等更新原渠道且保留工作流。
                        </p>
                    </div>
                    <div className="rounded-lg border border-stone-200 p-4 dark:border-stone-800">
                        <div className="text-sm font-semibold">4. 浏览器提示网络错误或无法访问？</div>
                        <p className="mt-1.5 text-xs leading-5 text-stone-500">
                            请确认复制的地址包含完整的 <code className="font-mono">https://</code> 协议头和端口，可先在浏览器新标签页直接打开该地址确认能否进入 ComfyUI 原生界面。
                        </p>
                    </div>
                </div>
            </div>
        </div>
    );
}
