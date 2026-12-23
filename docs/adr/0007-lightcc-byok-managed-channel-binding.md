# 0007: LightCC BYOK Managed Channel Binding

We integrate LightCC cloud GPUs by letting users bring their own LightCC API key (BYOK) in the browser and projecting each bound LightCC instance 1:1 onto a **Managed Channel** whose **Compute Host** URL is automatically synchronized from LightCC's API, rather than building a centralized proxy backend or introducing a separate task execution driver.

## Considered Options

- **Centralized backend proxy & platform billing**: Requires operating a backend service, user accounts, secret custody, and payment reconciliation, violating the project's local-first browser-direct architecture.
- **Dedicated LightCC TaskLifecycleDriver (serverless per-call API)**: Duplicates ComfyUI workflow adaptation, slot parsing, and WebSocket progress handling already solved by the ComfyUI driver, and breaks parity with local ComfyUI workflows.
- **Global singleton LightCC channel**: Prevents binding multiple cloud GPUs simultaneously (e.g., an RTX 4090 for images and an RTX 5090 for video) alongside local ComfyUI hosts.

## Consequences

- Downstream canvas generation, workflow slot parsing, **Local Queue** serialization, and **TaskEngine** execution work with zero protocol changes because every bound LightCC instance presents a standard ComfyUI **Compute Host** endpoint.
- The LightCC API key is stored locally in the browser (IndexedDB via `localforage`) and sent directly to `https://api.lightcc.cloud` over CORS.
- Instance lifecycle (start, stop, timed auto-stop, destroy) and **Compute Balance** recharge live alongside channel management. This safety boundary is intentionally one-way: destroying a cloud instance (in-app or externally on LightCC) automatically deletes its bound **Managed Channel**, falls back the default channel/models (recreating a builtin local channel if none remain), and cancels unsettled tasks for that channel; whereas manually unbinding a **Managed Channel** locally never stops or destroys the remote cloud instance.
