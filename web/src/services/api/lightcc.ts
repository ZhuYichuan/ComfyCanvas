export const LIGHTCC_API_BASE_URL = "https://api.lightcc.cloud";
export const LIGHTCC_OFFICIAL_IMAGE_ID = 75064;
export const LIGHTCC_OFFICIAL_IMAGE_URL = "https://lightcc.cloud/login?invitationCode=yKBHXCJF108947";
export const LIGHTCC_API_KEY_GUIDE_URL = "https://www.lightcc.cloud/APIOpen?invitationCode=yKBHXCJF108947";

export type LightccResponse<T> = {
    code: number;
    msg: string | null;
    data?: T;
};

/** 0:创建中 1:运行中 2:关机 3:启动中 4:关机中 5:未知 6:销毁 7:异常 8:重启中 */
export type LightccApplicationStatus = "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8";

export type LightccBillingMode = "0" | "1" | "2" | "3" | "4";

export type LightccApplication = {
    aId: string;
    aApplicationName: string | null;
    aContainerId?: string | null;
    aStatus: LightccApplicationStatus | string;
    aSystem?: string;
    aBillingMode?: LightccBillingMode | string;
    sRentalPrice?: number;
    sConsume?: number;
    aImageId?: number;
    imageTitle?: string;
    cpuModel?: string;
    aGpuNumbers?: number;
    aSystemDisk?: number;
    aDataDisk?: number;
    gpuModel?: string;
    cpuCores?: number;
    gpuMemorySize?: number;
    memorySize?: number;
    startTime?: string | null;
    createTime?: string | null;
    stopTime?: string | null;
    appLink?: string | null;
    /** 前端合并查询的定时关机时间 (yyyy-MM-dd HH:mm:ss) */
    timedStopAt?: string | null;
};

export type LightccImageInfo = {
    id: number;
    title: string;
    fileDirectory: string;
    description?: string | null;
    coverImgUrl?: string | null;
    ports?: string | null;
    price?: number;
};

export type LightccAvailableGpu = {
    gpu: string;
    gpuMemory: string;
    available: boolean;
    maxAvailable: number;
};

export type LightccGpuPrice = {
    actualPrice: number;
    discountPrice: number;
    originalPrice: number;
};

export type LightccBalance = {
    balance: number;
    voucher: number;
    hashrateBalance: number;
};

export type LightccPaymentMethod = "WeChat" | "Alipay" | "PayPal";

export type LightccPaymentInitResult = {
    orderNo: string;
    paymentUrl: string;
};

export type LightccPaymentStatus = "PENDING" | "SUCCESS" | "FAILED" | "EXPIRED";

export type LightccPaymentStatusResult = {
    orderNo: string;
    paymentMethod: string;
    paymentStatus: LightccPaymentStatus | string;
    totalAmount: number;
    paymentTime: string | null;
};

export type LightccCreateApplicationParams = {
    imageName: string;
    imageId: number;
    gpuModel: string;
    numberOfGPUs: number;
    billingMethod: LightccBillingMode;
    cycle: string;
    videoMemory: string;
};

export class LightccApiError extends Error {
    code: number;

    constructor(message: string, code = 500) {
        super(message);
        this.name = "LightccApiError";
        this.code = code;
    }
}

export const LIGHTCC_STATUS_LABELS: Record<string, string> = {
    "0": "创建中",
    "1": "运行中",
    "2": "已关机",
    "3": "启动中",
    "4": "关机中",
    "5": "未知",
    "6": "已销毁",
    "7": "异常",
    "8": "重启中",
};

export const LIGHTCC_BILLING_LABELS: Record<string, string> = {
    "0": "按量计费",
    "1": "包天",
    "2": "包周",
    "3": "包月",
    "4": "包年",
};

export function getLightccStatusLabel(status?: string | null): string {
    if (!status) return "未知";
    return LIGHTCC_STATUS_LABELS[String(status)] || `状态 ${status}`;
}

export function isLightccTransitionalStatus(status?: string | null): boolean {
    return status === "0" || status === "3" || status === "4" || status === "8";
}

export function normalizeLightccAppUrl(raw?: string | null): string {
    const trimmed = (raw || "").trim().replace(/\/+$/, "");
    if (!trimmed) return "";
    if (/^https?:\/\//i.test(trimmed)) return trimmed;
    return `https://${trimmed}`;
}

export function formatLightccDateTime(date: Date): string {
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

type FetchLike = typeof fetch;

type RequestOptions = {
    method?: "GET" | "POST" | "PUT" | "DELETE";
    body?: unknown;
    rawBody?: string;
    query?: Record<string, string | number | undefined | null>;
    fetchImpl?: FetchLike;
    allowErrorCodes?: number[];
};

async function lightccRequest<T>(apiKey: string, path: string, options: RequestOptions = {}): Promise<LightccResponse<T>> {
    const key = apiKey.trim();
    if (!key) {
        throw new LightccApiError("请先配置 LightCC API 密钥", 401);
    }

    const url = new URL(path.startsWith("/") ? path : `/${path}`, LIGHTCC_API_BASE_URL);
    if (options.query) {
        for (const [k, v] of Object.entries(options.query)) {
            if (v !== undefined && v !== null && v !== "") {
                url.searchParams.set(k, String(v));
            }
        }
    }

    const headers: Record<string, string> = {
        "X-Api-Key": key,
    };
    let body: string | undefined;
    if (options.rawBody !== undefined) {
        headers["Content-Type"] = "text/plain;charset=UTF-8";
        body = options.rawBody;
    } else if (options.body !== undefined) {
        headers["Content-Type"] = "application/json";
        body = JSON.stringify(options.body);
    }

    const fetchFn = options.fetchImpl || fetch;
    let res: Response;
    try {
        res = await fetchFn(url.toString(), {
            method: options.method || "GET",
            headers,
            body,
        });
    } catch (error) {
        throw new LightccApiError(
            error instanceof Error ? `无法连接 LightCC 服务：${error.message}` : "无法连接 LightCC 服务",
            0,
        );
    }

    let payload: LightccResponse<T> | null = null;
    try {
        payload = (await res.json()) as LightccResponse<T>;
    } catch {
        if (!res.ok) {
            throw new LightccApiError(`LightCC 请求失败 (HTTP ${res.status})`, res.status);
        }
        throw new LightccApiError("LightCC 返回了无效的响应格式", res.status || 500);
    }

    const code = typeof payload.code === "number" ? payload.code : res.status;
    if (code !== 200 && !options.allowErrorCodes?.includes(code)) {
        const defaultMsg = code === 401 ? "LightCC API 密钥无效或已过期" : `LightCC 接口错误 (${code})`;
        throw new LightccApiError(payload.msg || defaultMsg, code);
    }

    return payload;
}

export async function fetchLightccBalance(apiKey: string, fetchImpl?: FetchLike): Promise<LightccBalance> {
    const res = await lightccRequest<LightccBalance>(apiKey, "/recharge/order-info/openSelectBalance", { fetchImpl });
    return {
        balance: Number(res.data?.balance ?? 0),
        voucher: Number(res.data?.voucher ?? 0),
        hashrateBalance: Number(res.data?.hashrateBalance ?? 0),
    };
}

export async function fetchLightccApplications(
    apiKey: string,
    runningState?: "1" | "2" | "3",
    fetchImpl?: FetchLike,
): Promise<LightccApplication[]> {
    const res = await lightccRequest<LightccApplication[]>(apiKey, "/equipment/deviceServer/openApplication", {
        query: runningState ? { runningState } : undefined,
        fetchImpl,
    });
    return Array.isArray(res.data) ? res.data : [];
}

export async function fetchLightccApplicationDetails(
    apiKey: string,
    aId: string,
    fetchImpl?: FetchLike,
): Promise<LightccApplication> {
    const res = await lightccRequest<LightccApplication>(
        apiKey,
        `/equipment/deviceServer/openApplicationDetails/${encodeURIComponent(aId)}`,
        { fetchImpl },
    );
    if (!res.data) {
        throw new LightccApiError("未找到对应的 LightCC 实例详情", 404);
    }
    return res.data;
}

export async function fetchLightccApplicationLink(
    apiKey: string,
    aId: string,
    type: "1" | "2" | "3" = "3",
    fetchImpl?: FetchLike,
): Promise<string> {
    const res = await lightccRequest<{ domainName?: string; dynamicUrl?: string }>(
        apiKey,
        `/equipment/deviceServer/applicationLinks/${encodeURIComponent(type)}/${encodeURIComponent(aId)}`,
        { method: "POST", fetchImpl },
    );
    const dynamicUrl = (res.data?.dynamicUrl || "").trim();
    const domainName = (res.data?.domainName || "").trim();
    if (!dynamicUrl || !domainName) return "";
    if (/^https?:\/\//i.test(dynamicUrl)) return normalizeLightccAppUrl(dynamicUrl);
    return normalizeLightccAppUrl(`https://${dynamicUrl}.${domainName}`);
}

/**
 * 解析实例的 ComfyUI 访问地址：优先取详情中的 appLink，为空时回退调用 applicationLinks/3/{aId} 拼接。
 */
export async function resolveLightccAppUrl(
    apiKey: string,
    aId: string,
    existingAppLink?: string | null,
    fetchImpl?: FetchLike,
): Promise<string> {
    const direct = normalizeLightccAppUrl(existingAppLink);
    if (direct) return direct;
    try {
        return await fetchLightccApplicationLink(apiKey, aId, "3", fetchImpl);
    } catch {
        return "";
    }
}

export async function checkLightccApplicationStatus(
    apiKey: string,
    appUrl: string,
    fetchImpl?: FetchLike,
): Promise<boolean> {
    const normalized = normalizeLightccAppUrl(appUrl);
    if (!normalized) return false;
    try {
        const res = await lightccRequest<boolean>(apiKey, "/equipment/deviceServer/checkApplicationStatus", {
            method: "POST",
            rawBody: normalized,
            fetchImpl,
        });
        return Boolean(res.data);
    } catch {
        return false;
    }
}

export async function createLightccApplication(
    apiKey: string,
    params: LightccCreateApplicationParams,
    fetchImpl?: FetchLike,
): Promise<string> {
    const res = await lightccRequest<unknown>(apiKey, "/equipment/deviceServer/openCreateApplication", {
        method: "POST",
        body: params,
        fetchImpl,
    });
    const aId = (res.msg || (typeof res.data === "string" ? res.data : "") || "").trim();
    if (!aId) {
        throw new LightccApiError("创建实例成功但未返回应用 ID", 500);
    }
    return aId;
}

export async function startLightccApplication(apiKey: string, aId: string, fetchImpl?: FetchLike): Promise<void> {
    await lightccRequest<number>(apiKey, `/equipment/deviceServer/openRestartApplication/${encodeURIComponent(aId)}`, {
        method: "POST",
        fetchImpl,
    });
}

export async function stopLightccApplication(apiKey: string, aId: string, fetchImpl?: FetchLike): Promise<void> {
    await lightccRequest<number>(apiKey, `/equipment/deviceServer/openStopApplication/${encodeURIComponent(aId)}`, {
        method: "POST",
        fetchImpl,
    });
}

export async function destroyLightccApplication(apiKey: string, aId: string, fetchImpl?: FetchLike): Promise<void> {
    await lightccRequest<number>(apiKey, `/equipment/deviceServer/openDestructionApplication/${encodeURIComponent(aId)}`, {
        method: "POST",
        fetchImpl,
    });
}

export async function setLightccTimedStop(
    apiKey: string,
    aId: string,
    stopTime: string,
    fetchImpl?: FetchLike,
): Promise<void> {
    await lightccRequest<unknown>(apiKey, `/equipment/deviceServer/openTimedStopApplication/${encodeURIComponent(aId)}`, {
        method: "GET",
        query: { stopTime },
        fetchImpl,
    });
}

export async function cancelLightccTimedStop(apiKey: string, aId: string, fetchImpl?: FetchLike): Promise<void> {
    await lightccRequest<unknown>(apiKey, `/equipment/deviceServer/cancelTimedStopApplication/${encodeURIComponent(aId)}`, {
        method: "GET",
        fetchImpl,
    });
}

/**
 * 查询定时关机时间；LightCC 约定 code=500 表示未设置定时关机，返回 null。
 */
export async function viewLightccTimedStop(
    apiKey: string,
    aId: string,
    fetchImpl?: FetchLike,
): Promise<string | null> {
    const res = await lightccRequest<unknown>(
        apiKey,
        `/equipment/deviceServer/viewTimedStopApplication/${encodeURIComponent(aId)}`,
        {
            method: "GET",
            allowErrorCodes: [500],
            fetchImpl,
        },
    );
    if (res.code !== 200 || !res.msg) return null;
    const text = res.msg.trim();
    return /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}$/.test(text) ? text : null;
}

export async function fetchLightccImageInfo(
    apiKey: string,
    imageId: number | string,
    fetchImpl?: FetchLike,
): Promise<LightccImageInfo> {
    const res = await lightccRequest<LightccImageInfo>(
        apiKey,
        `/system/applicationImage/openGetInfoById/${encodeURIComponent(String(imageId))}`,
        { fetchImpl },
    );
    if (!res.data) {
        throw new LightccApiError(`未找到镜像 ${imageId}`, 404);
    }
    return res.data;
}

export async function fetchLightccImages(
    apiKey: string,
    title?: string,
    fetchImpl?: FetchLike,
): Promise<LightccImageInfo[]> {
    const res = await lightccRequest<LightccImageInfo[]>(apiKey, "/system/applicationImage/openListByUser", {
        query: title ? { title } : undefined,
        fetchImpl,
    });
    return Array.isArray(res.data) ? res.data : [];
}

export async function fetchLightccAvailableGpus(
    apiKey: string,
    imageId: number | string,
    fetchImpl?: FetchLike,
): Promise<LightccAvailableGpu[]> {
    const res = await lightccRequest<LightccAvailableGpu[]>(apiKey, "/equipment/deviceServer/openAvailableGpuConfig", {
        query: { imageId: String(imageId) },
        fetchImpl,
    });
    return Array.isArray(res.data) ? res.data : [];
}

export async function fetchLightccGpuPrice(
    apiKey: string,
    params: {
        gpuModel: string;
        gpuCount: number;
        billingMode: LightccBillingMode;
        cycle: string;
        videoMemory: string;
    },
    fetchImpl?: FetchLike,
): Promise<LightccGpuPrice> {
    const res = await lightccRequest<Record<string, number>>(apiKey, "/recharge/charge/getGpuPrice", {
        query: {
            gpuModel: params.gpuModel,
            gpuCount: String(params.gpuCount),
            billingMode: params.billingMode,
            cycle: params.cycle,
            videoMemory: params.videoMemory,
        },
        fetchImpl,
    });
    const data = res.data || {};
    const actualPrice = Number(data[params.gpuModel] ?? data.gpuModelPrice ?? 0);
    return {
        actualPrice,
        discountPrice: Number(data.discountPrice ?? 0),
        originalPrice: Number(data.gpuModelPrice ?? actualPrice),
    };
}

export async function initiateLightccPayment(
    apiKey: string,
    params: {
        amount: number;
        paymentMethod: LightccPaymentMethod;
        productType?: "0" | "1";
        productId?: number;
    },
    fetchImpl?: FetchLike,
): Promise<LightccPaymentInitResult> {
    const amount = Math.round(params.amount);
    if (!Number.isFinite(amount) || amount < 1) {
        throw new LightccApiError("充值金额必须为不小于 1 元的整数", 400);
    }
    const res = await lightccRequest<LightccPaymentInitResult>(apiKey, "/recharge/payments/initiatePayment", {
        method: "POST",
        body: {
            amount,
            paymentMethod: params.paymentMethod,
            productType: params.productType ?? "0",
            ...(params.productId !== undefined ? { productId: params.productId } : {}),
        },
        fetchImpl,
    });
    if (!res.data?.orderNo || !res.data?.paymentUrl) {
        throw new LightccApiError("发起支付失败：未返回订单号或支付链接", 500);
    }
    return res.data;
}

export async function checkLightccPaymentStatus(
    apiKey: string,
    orderNo: string,
    fetchImpl?: FetchLike,
): Promise<LightccPaymentStatusResult> {
    const res = await lightccRequest<LightccPaymentStatusResult>(apiKey, "/recharge/payments/checkPaymentStatus", {
        query: { orderNo },
        fetchImpl,
    });
    if (!res.data) {
        throw new LightccApiError("查询支付状态失败", 500);
    }
    return res.data;
}

export type LightccPaymentPresentation = "qr" | "qr_and_link" | "html_form" | "link";

export function classifyLightccPaymentUrl(
    paymentUrl: string,
    method: LightccPaymentMethod,
): LightccPaymentPresentation {
    const trimmed = paymentUrl.trim();
    if (/^<(!doctype|html|form|script)/i.test(trimmed)) {
        return "html_form";
    }
    if (/^weixin:\/\//i.test(trimmed) || method === "WeChat") {
        return "qr";
    }
    if (/^alipays?:\/\//i.test(trimmed) || /^https?:\/\/qr\.alipay\.com\//i.test(trimmed)) {
        return "qr";
    }
    if (/^https?:\/\//i.test(trimmed)) {
        return method === "Alipay" ? "qr_and_link" : "link";
    }
    return "qr";
}
