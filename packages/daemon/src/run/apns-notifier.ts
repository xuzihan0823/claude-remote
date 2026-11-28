import { isRecord, type PushEvent } from "@claude-remote/push-gateway/protocol";
import type { PushDevices } from "./push-devices.js";

export function createApnsNotifier(devices: PushDevices, gatewayUrl: string, fetchFn: typeof fetch = fetch, timeoutMs = 8_000) {
  return async (event: PushEvent): Promise<void> => {
    try {
      const timestamp = Date.now();
      if ("expiresAt" in event && Math.floor(event.expiresAt / 1000) <= Math.floor(timestamp / 1000)) return;
      await Promise.all(devices.list(timestamp).map(async (device) => {
        try {
          const response = await fetchFn(`${gatewayUrl}/v1/push`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(devices.proof(device, event, timestamp)),
            redirect: "error",
            signal: AbortSignal.timeout(timeoutMs),
          });
          if (response.status === 410 || response.status === 401) {
            const result: unknown = await response.json();
            if (isRecord(result) && (
              (response.status === 410 && result.error === "invalid_device" && (
                (result.apnsStatus === 410 && result.reason === "Unregistered") ||
                (result.apnsStatus === 400 && result.reason === "BadDeviceToken")
              )) || (response.status === 401 && result.error === "invalid_credential")
            )) {
              await devices.removeInvalid(device);
              return;
            }
          } else {
            await response.body?.cancel();
          }
          if (!response.ok) console.warn(`APNs notification failed: HTTP ${response.status}`);
        } catch {
          console.warn("APNs notification failed");
        }
      }));
    } catch {
      console.warn("APNs notification failed");
    }
  };
}
