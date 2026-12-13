import { beforeEach, describe, expect, it } from "vitest";

import { createBuiltinModelChannel, createModelChannel } from "../use-config-store";
import {
    isOnboardingTourDone,
    shouldAutoStartOnboardingTour,
    useOnboardingTourStore,
} from "../use-onboarding-tour-store";

describe("useOnboardingTourStore & trigger rules", () => {
    beforeEach(() => {
        window.localStorage.clear();
        useOnboardingTourStore.setState({ active: false, step: 0 });
    });

    it("auto-starts only for zero-config first-time users", () => {
        const builtin = createBuiltinModelChannel();
        expect(
            shouldAutoStartOnboardingTour({
                tourDone: false,
                hasLightccKey: false,
                channels: [builtin],
            }),
        ).toBe(true);
    });

    it("skips auto-start when already completed or skipped", () => {
        expect(
            shouldAutoStartOnboardingTour({
                tourDone: true,
                hasLightccKey: false,
                channels: [createBuiltinModelChannel()],
            }),
        ).toBe(false);
    });

    it("skips auto-start when LightCC key, LightCC channel, AutoDL, or custom remote host exists", () => {
        const builtin = createBuiltinModelChannel();
        expect(
            shouldAutoStartOnboardingTour({
                tourDone: false,
                hasLightccKey: true,
                channels: [builtin],
            }),
        ).toBe(false);

        const lightccChannel = createModelChannel({
            id: "lightcc-1",
            name: "LightCC 5090",
            baseUrl: "https://node1.lightcc.cloud",
            cloudProvider: { provider: "lightcc", appId: "1" },
        });
        expect(
            shouldAutoStartOnboardingTour({
                tourDone: false,
                hasLightccKey: false,
                channels: [builtin, lightccChannel],
            }),
        ).toBe(false);

        const autodlChannel = createModelChannel({
            id: "autodl",
            name: "AutoDL 云端 ComfyUI",
            baseUrl: "https://u1.seetacloud.com:8443",
        });
        expect(
            shouldAutoStartOnboardingTour({
                tourDone: false,
                hasLightccKey: false,
                channels: [autodlChannel],
            }),
        ).toBe(false);

        const lanChannel = createModelChannel({
            id: "lan-1",
            name: "工作室主机",
            baseUrl: "http://192.168.1.50:8188",
            comfyuiProxyUrl: "http://192.168.1.50:8188",
        });
        expect(
            shouldAutoStartOnboardingTour({
                tourDone: false,
                hasLightccKey: false,
                channels: [lanChannel],
            }),
        ).toBe(false);
    });

    it("handles start, step transitions, finish persistence, and replay", () => {
        useOnboardingTourStore.getState().startTour(0);
        expect(useOnboardingTourStore.getState().active).toBe(true);
        expect(useOnboardingTourStore.getState().step).toBe(0);

        useOnboardingTourStore.getState().setStep(2);
        expect(useOnboardingTourStore.getState().step).toBe(2);

        useOnboardingTourStore.getState().finishTour();
        expect(useOnboardingTourStore.getState().active).toBe(false);
        expect(isOnboardingTourDone()).toBe(true);

        useOnboardingTourStore.getState().replayTour();
        expect(useOnboardingTourStore.getState().active).toBe(true);
        expect(useOnboardingTourStore.getState().step).toBe(0);
        expect(isOnboardingTourDone()).toBe(false);
    });
});
