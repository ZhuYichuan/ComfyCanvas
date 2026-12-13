import { Tour, type TourProps } from "antd";
import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";

import { useConfigStore } from "@/stores/use-config-store";
import { useLightccStore } from "@/stores/use-lightcc-store";
import {
    isOnboardingTourDone,
    shouldAutoStartOnboardingTour,
    useOnboardingTourStore,
} from "@/stores/use-onboarding-tour-store";

const STEP_SELECTORS = [
    '[data-tour="home-guide-btn"]',
    '[data-tour="guide-lightcc-card"]',
    '[data-tour="guide-lightcc-key-steps"]',
    '[data-tour="guide-lightcc-open-config"]',
] as const;

export function OnboardingTourHost() {
    const location = useLocation();
    const navigate = useNavigate();

    const channels = useConfigStore((s) => s.config.channels);
    const lightccApiKey = useLightccStore((s) => s.apiKey);

    const active = useOnboardingTourStore((s) => s.active);
    const step = useOnboardingTourStore((s) => s.step);
    const startTour = useOnboardingTourStore((s) => s.startTour);
    const setStep = useOnboardingTourStore((s) => s.setStep);
    const finishTour = useOnboardingTourStore((s) => s.finishTour);

    const autoCheckedRef = useRef(false);
    const [targetEl, setTargetEl] = useState<HTMLElement | null>(null);

    // 仅在首次访问首页且零配置时自动触发一次聚光灯漫游
    useEffect(() => {
        if (autoCheckedRef.current) return;
        if (location.pathname !== "/") return;
        autoCheckedRef.current = true;

        const timer = window.setTimeout(() => {
            const shouldStart = shouldAutoStartOnboardingTour({
                tourDone: isOnboardingTourDone(),
                hasLightccKey: Boolean(useLightccStore.getState().apiKey.trim()),
                channels: useConfigStore.getState().config.channels,
            });
            if (shouldStart) {
                startTour(0);
            }
        }, 400);
        return () => window.clearTimeout(timer);
    }, [location.pathname, startTour]);

    // 跨路由切换后轮询等待目标元素挂载，避免黑色遮罩挖空跳位
    useEffect(() => {
        if (!active) {
            setTargetEl(null);
            return;
        }
        const expectedPath = step === 0 ? "/" : "/guide";
        if (location.pathname !== expectedPath) {
            setTargetEl(null);
            return;
        }

        const selector = STEP_SELECTORS[step];
        if (!selector) {
            setTargetEl(null);
            return;
        }

        let cancelled = false;
        let attempts = 0;

        const resolveTarget = () => {
            if (cancelled) return;
            const el = document.querySelector<HTMLElement>(selector);
            if (el) {
                setTargetEl(el);
                return;
            }
            attempts += 1;
            if (attempts < 20) {
                window.setTimeout(resolveTarget, 60);
            }
        };

        setTargetEl(null);
        resolveTarget();

        return () => {
            cancelled = true;
        };
    }, [active, step, location.pathname, channels, lightccApiKey]);

    const steps = useMemo<TourProps["steps"]>(
        () => [
            {
                title: "第 1 步：先打开使用手册",
                description:
                    "首次使用建议先花 1 分钟完成算力接入，无需繁琐的本地环境配置。点击「前往使用手册」或直接点击高亮按钮开始。",
                target: () => targetEl as HTMLElement,
                nextButtonProps: { children: "前往使用手册" },
            },
            {
                title: "第 2 步：推荐选用 LightCC 光算云",
                description:
                    "LightCC 提供官方预装镜像并深度集成至系统内；新人通过邀请链接注册送 3 元体验券（可免费体验 5090 1 小时），首充 50 送 10 元。",
                target: () => targetEl as HTMLElement,
                prevButtonProps: { children: "返回首页" },
                nextButtonProps: { children: "下一步" },
            },
            {
                title: "第 3 步：注册并复制 API Key",
                description:
                    "点击此卡片按钮打开带邀请福利的 API 开放平台，页内完成注册/登录后即可申请并复制您的 apiKey（附有位置示例图）。",
                target: () => targetEl as HTMLElement,
                prevButtonProps: { children: "上一步" },
                nextButtonProps: { children: "下一步" },
            },
            {
                title: "第 4 步：打开渠道面板一键绑定与充值",
                description:
                    "点击此按钮填入刚刚复制的 API Key，即可在系统内一键创建开机、自动同步 ComfyUI 地址、设置 2 小时定时关机并扫码充值。",
                target: () => targetEl as HTMLElement,
                prevButtonProps: { children: "上一步" },
                nextButtonProps: { children: "完成引导" },
            },
        ],
        [targetEl],
    );

    const handleChange = (nextStep: number) => {
        if (step === 0 && nextStep === 1) {
            navigate("/guide");
            setStep(1);
            return;
        }
        if (step === 1 && nextStep === 0) {
            navigate("/");
            setStep(0);
            return;
        }
        setStep(nextStep);
    };

    const isTargetOnCurrentRoute =
        active &&
        Boolean(targetEl) &&
        ((step === 0 && location.pathname === "/") || (step >= 1 && location.pathname === "/guide"));

    return (
        <Tour
            open={isTargetOnCurrentRoute}
            current={step}
            steps={steps}
            zIndex={1050}
            mask={{ color: "rgba(0, 0, 0, 0.62)" }}
            onChange={handleChange}
            onClose={finishTour}
            onFinish={finishTour}
        />
    );
}
