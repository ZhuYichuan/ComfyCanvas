import { describe, expect, it, vi } from "vitest";

import {
    checkLightccPaymentStatus,
    classifyLightccPaymentUrl,
    fetchLightccBalance,
    fetchLightccGpuPrice,
    initiateLightccPayment,
    LightccApiError,
    resolveLightccAppUrl,
    viewLightccTimedStop,
} from "../lightcc";

function mockJsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
    });
}

describe("lightcc API client", () => {
    it("sends X-Api-Key header and parses Compute Balance", async () => {
        const fetchMock = vi.fn().mockResolvedValueOnce(
            mockJsonResponse({
                code: 200,
                msg: "查询成功",
                data: { balance: 88.5, voucher: 3, hashrateBalance: 1200 },
            }),
        );

        const result = await fetchLightccBalance("test-key-123", fetchMock);
        expect(result).toEqual({ balance: 88.5, voucher: 3, hashrateBalance: 1200 });

        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe("https://api.lightcc.cloud/recharge/order-info/openSelectBalance");
        expect((init?.headers as Record<string, string>)["X-Api-Key"]).toBe("test-key-123");
    });

    it("throws LightccApiError on non-200 business code", async () => {
        const fetchMock = vi.fn().mockResolvedValueOnce(
            mockJsonResponse({ code: 401, msg: "API Key 无效", data: null }, 200),
        );

        await expect(fetchLightccBalance("bad-key", fetchMock)).rejects.toThrow(LightccApiError);
    });

    it("falls back to applicationLinks/3/{aId} when appLink is missing", async () => {
        const fetchMock = vi.fn().mockResolvedValueOnce(
            mockJsonResponse({
                code: 200,
                msg: "操作成功",
                data: { domainName: "lightcc.cloud", dynamicUrl: "abc123.swiftlink54" },
            }),
        );

        const url = await resolveLightccAppUrl("key", "app-99", null, fetchMock);
        expect(url).toBe("https://abc123.swiftlink54.lightcc.cloud");
        expect(fetchMock.mock.calls[0][0]).toBe("https://api.lightcc.cloud/equipment/deviceServer/applicationLinks/3/app-99");
    });

    it("returns null when viewTimedStop returns code 500 (not configured)", async () => {
        const fetchMock = vi.fn().mockResolvedValueOnce(
            mockJsonResponse({ code: 500, msg: "未设置定时关机" }),
        );

        const stopAt = await viewLightccTimedStop("key", "app-1", fetchMock);
        expect(stopAt).toBeNull();
    });

    it("returns formatted timestamp when viewTimedStop succeeds", async () => {
        const fetchMock = vi.fn().mockResolvedValueOnce(
            mockJsonResponse({ code: 200, msg: "2026-12-13 15:30:00" }),
        );

        const stopAt = await viewLightccTimedStop("key", "app-1", fetchMock);
        expect(stopAt).toBe("2026-12-13 15:30:00");
    });

    it("parses GPU dynamic key price response", async () => {
        const fetchMock = vi.fn().mockResolvedValueOnce(
            mockJsonResponse({
                code: 200,
                msg: null,
                data: { "4090": 1.88, discountPrice: 0.1, gpuModelPrice: 1.98 },
            }),
        );

        const price = await fetchLightccGpuPrice(
            "key",
            { gpuModel: "4090", gpuCount: 1, billingMode: "0", cycle: "0", videoMemory: "24G" },
            fetchMock,
        );
        expect(price).toEqual({ actualPrice: 1.88, discountPrice: 0.1, originalPrice: 1.98 });
    });

    it("validates integer amount on initiatePayment and parses payment status", async () => {
        await expect(
            initiateLightccPayment("key", { amount: 0, paymentMethod: "WeChat" }),
        ).rejects.toThrow(LightccApiError);

        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(
                mockJsonResponse({
                    code: 200,
                    msg: "操作成功",
                    data: { orderNo: "ORD-1", paymentUrl: "weixin://wxpay/bizpayurl?pr=xyz" },
                }),
            )
            .mockResolvedValueOnce(
                mockJsonResponse({
                    code: 200,
                    msg: "操作成功",
                    data: {
                        orderNo: "ORD-1",
                        paymentMethod: "wechat",
                        paymentStatus: "SUCCESS",
                        totalAmount: 10,
                        paymentTime: "2026-12-13 12:00:00",
                    },
                }),
            );

        const initRes = await initiateLightccPayment("key", { amount: 10, paymentMethod: "WeChat" }, fetchMock);
        expect(initRes.orderNo).toBe("ORD-1");

        const statusRes = await checkLightccPaymentStatus("key", "ORD-1", fetchMock);
        expect(statusRes.paymentStatus).toBe("SUCCESS");
    });

    it("classifies WeChat and Alipay paymentUrl formats properly", () => {
        expect(classifyLightccPaymentUrl("weixin://wxpay/bizpayurl?pr=vs3rsa1", "WeChat")).toBe("qr");
        expect(classifyLightccPaymentUrl("https://qr.alipay.com/bax01234", "Alipay")).toBe("qr");
        expect(classifyLightccPaymentUrl("alipays://platformapi/startapp?appId=20000067", "Alipay")).toBe("qr");
        expect(classifyLightccPaymentUrl("https://openapi.alipay.com/gateway.do?foo=bar", "Alipay")).toBe("qr_and_link");
        expect(classifyLightccPaymentUrl('<form name="punchout_form" method="post"></form>', "Alipay")).toBe("html_form");
    });
});
