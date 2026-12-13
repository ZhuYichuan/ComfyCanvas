import { create } from "zustand";

import { AUTODL_CHANNEL_ID, isLocalhostUrl } from "@/pages/guide/guide-onboarding";
import type { ModelChannel } from "@/stores/use-config-store";

export const ONBOARDING_TOUR_DONE_KEY = "infinite-canvas:onboarding_tour_done";

export function isOnboardingTourDone(): boolean {
    try {
        return window.localStorage.getItem(ONBOARDING_TOUR_DONE_KEY) === "1";
    } catch {
        return false;
    }
}

export function markOnboardingTourDone(done = true): void {
    try {
        if (done) {
            window.localStorage.setItem(ONBOARDING_TOUR_DONE_KEY, "1");
        } else {
            window.localStorage.removeItem(ONBOARDING_TOUR_DONE_KEY);
        }
    } catch {
        // ignore storage errors in restricted environments
    }
}

export function shouldAutoStartOnboardingTour(params: {
    tourDone: boolean;
    hasLightccKey: boolean;
    channels: ModelChannel[];
}): boolean {
    const { tourDone, hasLightccKey, channels } = params;
    if (tourDone || hasLightccKey) return false;

    const hasConfiguredCompute = channels.some((channel) => {
        if (channel.cloudProvider?.provider === "lightcc") return true;
        const url = (channel.comfyuiProxyUrl || channel.baseUrl || "").trim();
        if (
            channel.id === AUTODL_CHANNEL_ID ||
            /autodl/i.test(channel.name || "") ||
            /autodl|seetacloud/i.test(url)
        ) {
            return true;
        }
        return Boolean(url) && !isLocalhostUrl(url);
    });

    return !hasConfiguredCompute;
}

type OnboardingTourState = {
    active: boolean;
    step: number;
    startTour: (step?: number) => void;
    setStep: (step: number) => void;
    finishTour: () => void;
    replayTour: () => void;
};

export const useOnboardingTourStore = create<OnboardingTourState>((set) => ({
    active: false,
    step: 0,
    startTour: (step = 0) => set({ active: true, step }),
    setStep: (step) => set({ step }),
    finishTour: () => {
        markOnboardingTourDone(true);
        set({ active: false });
    },
    replayTour: () => {
        markOnboardingTourDone(false);
        set({ active: true, step: 0 });
    },
}));
