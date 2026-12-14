import { App, Button, InputNumber, Modal, QRCode, Segmented, Spin } from "antd";
import { CheckCircle2, ExternalLink, RefreshCw, Wallet } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import {
    checkLightccPaymentStatus,
    classifyLightccPaymentUrl,
    initiateLightccPayment,
    type LightccPaymentInitResult,
    type LightccPaymentMethod,
} from "@/services/api/lightcc";
import { useLightccStore } from "@/stores/use-lightcc-store";

const PRESET_AMOUNTS = [10, 30, 50, 100, 200];

function openPaymentHtmlForm(html: string): boolean {
    const win = window.open("", "_blank", "noopener,noreferrer");
    if (!win) return false;
    win.document.open();
    win.document.write(html);
    win.document.close();
    return true;
}

export function LightccRechargeModal() {
    const { message } = App.useApp();
    const open = useLightccStore((s) => s.rechargeModalOpen);
    const setOpen = useLightccStore((s) => s.setRechargeModalOpen);
    const apiKey = useLightccStore((s) => s.apiKey);
    const balance = useLightccStore((s) => s.balance);
    const refreshBalance = useLightccStore((s) => s.refreshBalance);

    const [amount, setAmount] = useState<number>(30);
    const [method, setMethod] = useState<LightccPaymentMethod>("WeChat");
    const [submitting, setSubmitting] = useState(false);
    const [order, setOrder] = useState<LightccPaymentInitResult | null>(null);
    const [orderStatus, setOrderStatus] = useState<string>("IDLE");
    const pollRef = useRef<number | null>(null);

    const stopPolling = () => {
        if (pollRef.current !== null) {
            window.clearInterval(pollRef.current);
            pollRef.current = null;
        }
    };

    const resetOrder = () => {
        stopPolling();
        setOrder(null);
        setOrderStatus("IDLE");
    };

    useEffect(() => {
        if (!open) {
            resetOrder();
        }
        return () => stopPolling();
    }, [open]);

    const pollOnce = async (orderNo: string) => {
        if (!apiKey.trim()) return;
        try {
            const res = await checkLightccPaymentStatus(apiKey, orderNo);
            setOrderStatus(res.paymentStatus);
            if (res.paymentStatus === "SUCCESS") {
                stopPolling();
                await refreshBalance().catch(() => undefined);
                message.success(`充值成功（¥${res.totalAmount}），余额已刷新`);
            } else if (res.paymentStatus === "FAILED" || res.paymentStatus === "EXPIRED") {
                stopPolling();
            }
        } catch {
            // 轮询瞬时失败时保持继续轮询
        }
    };

    const handleStartPayment = async () => {
        if (!apiKey.trim()) {
            message.warning("请先在渠道设置中配置 LightCC API 密钥");
            return;
        }
        const intAmount = Math.round(amount || 0);
        if (intAmount < 1) {
            message.warning("请输入不小于 1 元的整数金额");
            return;
        }
        setSubmitting(true);
        try {
            const res = await initiateLightccPayment(apiKey, {
                amount: intAmount,
                paymentMethod: method,
                productType: "0",
            });
            setOrder(res);
            setOrderStatus("PENDING");
            const presentation = classifyLightccPaymentUrl(res.paymentUrl, method);
            if (presentation === "html_form") {
                if (!openPaymentHtmlForm(res.paymentUrl)) {
                    message.warning("浏览器拦截了支付新窗口，请点击下方按钮打开支付页面");
                }
            } else if (presentation === "link") {
                window.open(res.paymentUrl, "_blank", "noopener,noreferrer");
            }
            stopPolling();
            pollRef.current = window.setInterval(() => {
                void pollOnce(res.orderNo);
            }, 3000);
        } catch (error) {
            message.error(error instanceof Error ? error.message : "发起支付失败");
        } finally {
            setSubmitting(false);
        }
    };

    const presentation = order?.paymentUrl ? classifyLightccPaymentUrl(order.paymentUrl, method) : null;
    const showQrCode = presentation === "qr" || presentation === "qr_and_link";
    const showExternalLink = presentation === "qr_and_link" || presentation === "link" || presentation === "html_form";

    return (
        <Modal
            open={open}
            zIndex={1100}
            title={
                <div className="flex items-center gap-2">
                    <Wallet className="size-4" />
                    <span>LightCC 账户余额充值</span>
                </div>
            }
            onCancel={() => setOpen(false)}
            footer={null}
            width={460}
            destroyOnHidden
        >
            <div className="space-y-4 pt-2">
                {balance && (
                    <div className="flex items-center justify-between rounded-lg border border-stone-200 px-3 py-2 text-xs dark:border-stone-800">
                        <div className="flex flex-wrap items-center gap-3">
                            <span>
                                余额 <strong className="text-sm font-semibold">¥{balance.balance.toFixed(2)}</strong>
                            </span>
                            <span className="text-stone-500">代金券 ¥{balance.voucher.toFixed(2)}</span>
                            <span className="text-stone-500">算力点 {balance.hashrateBalance}</span>
                        </div>
                        <Button size="small" type="text" icon={<RefreshCw className="size-3.5" />} onClick={() => void refreshBalance()} />
                    </div>
                )}

                {!order ? (
                    <>
                        <div>
                            <div className="mb-2 text-xs text-stone-500">选择充值金额（人民币，整数元）</div>
                            <div className="grid grid-cols-5 gap-2">
                                {PRESET_AMOUNTS.map((val) => (
                                    <Button
                                        key={val}
                                        type={amount === val ? "primary" : "default"}
                                        onClick={() => setAmount(val)}
                                    >
                                        ¥{val}
                                    </Button>
                                ))}
                            </div>
                            <div className="mt-2.5 flex items-center gap-2">
                                <span className="text-xs text-stone-500">自定义金额：</span>
                                <InputNumber
                                    min={1}
                                    max={50000}
                                    precision={0}
                                    value={amount}
                                    onChange={(v) => setAmount(typeof v === "number" ? v : 1)}
                                    prefix="¥"
                                    className="w-32"
                                />
                            </div>
                        </div>

                        <div>
                            <div className="mb-2 text-xs text-stone-500">支付方式</div>
                            <Segmented
                                block
                                value={method}
                                onChange={(val) => setMethod(val as LightccPaymentMethod)}
                                options={[
                                    { label: "微信扫码支付", value: "WeChat" },
                                    { label: "支付宝扫码 / 网页支付", value: "Alipay" },
                                ]}
                            />
                        </div>

                        <Button type="primary" block size="large" loading={submitting} onClick={() => void handleStartPayment()}>
                            立即充值 ¥{Math.round(amount || 0)}
                        </Button>
                    </>
                ) : (
                    <div className="flex flex-col items-center space-y-3 py-2 text-center">
                        {orderStatus === "SUCCESS" ? (
                            <>
                                <CheckCircle2 className="size-12 text-emerald-500" />
                                <div className="text-base font-medium">支付成功，余额已更新</div>
                                <div className="text-xs text-stone-500">订单号：{order.orderNo}</div>
                                <Button type="primary" onClick={() => setOpen(false)}>
                                    完成
                                </Button>
                            </>
                        ) : (
                            <>
                                {showQrCode && order?.paymentUrl && (
                                    <div className="rounded-xl border border-stone-200 bg-white p-3">
                                        <QRCode value={order.paymentUrl} size={196} bordered={false} color="#000000" bgColor="#ffffff" />
                                    </div>
                                )}

                                {showExternalLink && order?.paymentUrl && (
                                    <Button
                                        type={showQrCode ? "default" : "primary"}
                                        icon={<ExternalLink className="size-4" />}
                                        onClick={() => {
                                            if (presentation === "html_form") {
                                                if (!openPaymentHtmlForm(order.paymentUrl)) {
                                                    message.warning("浏览器拦截了弹窗，请允许弹窗后重试");
                                                }
                                            } else {
                                                window.open(order.paymentUrl, "_blank", "noopener,noreferrer");
                                            }
                                        }}
                                    >
                                        {showQrCode ? "在新窗口打开支付宝收银台" : "前往支付宝完成支付"}
                                    </Button>
                                )}

                                <div className="text-sm font-medium">
                                    {method === "WeChat" && showQrCode
                                        ? "请使用微信扫一扫完成支付"
                                        : presentation === "qr"
                                          ? "请使用支付宝扫一扫完成支付"
                                          : presentation === "qr_and_link"
                                            ? "请使用支付宝扫码或点击下方按钮前往收银台支付"
                                            : "请在新打开的页面中完成支付"}{" "}
                                    · ¥{Math.round(amount)}
                                </div>
                                <div className="flex items-center gap-2 text-xs text-stone-500">
                                    {orderStatus === "PENDING" && <Spin size="small" />}
                                    <span>
                                        订单号 {order.orderNo} ·{" "}
                                        {orderStatus === "PENDING"
                                            ? "等待支付确认..."
                                            : orderStatus === "EXPIRED"
                                              ? "订单已过期"
                                              : orderStatus === "FAILED"
                                                ? "支付失败"
                                                : orderStatus}
                                    </span>
                                </div>

                                <div className="flex items-center gap-2 pt-1">
                                    <Button size="small" onClick={() => void pollOnce(order.orderNo)}>
                                        我已支付，立即查询
                                    </Button>
                                    <Button size="small" type="text" onClick={resetOrder}>
                                        更换金额 / 方式
                                    </Button>
                                </div>
                            </>
                        )}
                    </div>
                )}
            </div>
        </Modal>
    );
}
