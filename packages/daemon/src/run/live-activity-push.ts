import { setTimeout as delay } from "node:timers/promises";
import {
  CLOCK_SKEW_MS, isLiveActivityLocale, isLiveActivityToken, isOpaqueKey, isRecord, isUuid, parseLiveActivityPushEvent,
  type LiveActivityPushEvent, type PushEnvironment,
} from "@claude-remote/push-gateway/protocol";
import type { PendingActivityInteraction } from "./approval.js";
import type { PushDevices } from "./push-devices.js";

const MAX_ACTIVITIES = 32;
const ACTIVITY_TTL_MS = 9 * 60 * 60_000;
const TIMESTAMP_HEADROOM_MS = 5_000;

export interface LiveActivityRegistration {
  deviceId: string;
  activityId: string;
  token: string;
  environment: PushEnvironment;
  locale: string;
}

interface LiveActivity extends LiveActivityRegistration {
  registeredAt: number;
  expiresAt: number;
}

export function isLiveActivityId(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 128;
}

export function parseLiveActivityRegistration(value: unknown): LiveActivityRegistration | undefined {
  if (!isRecord(value) || Object.keys(value).length !== (Object.hasOwn(value, "locale") ? 5 : 4)) return;
  const { deviceId, activityId, token, environment, locale = "zh" } = value;
  if (isUuid(deviceId) && isLiveActivityId(activityId) && isLiveActivityToken(token) && isLiveActivityLocale(locale) &&
      (environment === "sandbox" || environment === "production")) {
    return { deviceId, activityId, token, environment, locale };
  }
}

export class LiveActivityRegistry {
  readonly #activities = new Map<string, LiveActivity>();

  upsert(registration: LiveActivityRegistration, now = Date.now()): boolean {
    this.prune(now);
    const deviceId = registration.deviceId.toLowerCase();
    if (!this.#activities.has(deviceId) && this.#activities.size >= MAX_ACTIVITIES) return false;
    this.#activities.set(deviceId, { ...registration, deviceId, registeredAt: now, expiresAt: now + ACTIVITY_TTL_MS });
    return true;
  }

  remove(deviceId: string, activityId?: string): boolean {
    const key = deviceId.toLowerCase();
    if (activityId !== undefined && this.#activities.get(key)?.activityId !== activityId) return false;
    return this.#activities.delete(key);
  }

  list(now = Date.now()): readonly LiveActivity[] {
    return [...this.#activities.values()].filter(activity => activity.expiresAt > now);
  }

  removeInvalid(snapshot: LiveActivity): boolean {
    return this.#activities.get(snapshot.deviceId) === snapshot && this.remove(snapshot.deviceId);
  }

  prune(now = Date.now()): string[] {
    const expired: string[] = [];
    for (const [deviceId, activity] of this.#activities) {
      if (activity.expiresAt <= now) {
        this.remove(deviceId);
        expired.push(deviceId);
      }
    }
    return expired;
  }
}

type ActivityRun = { sessionId: string; startedAt: number };
export type LiveActivityTerminal = Omit<Extract<LiveActivityPushEvent, { event: "end" }>, "event" | "locale" | "dismissAfterSeconds">;

export function projectLiveActivity(
  pending: PendingActivityInteraction[], activeRun: (sessionId?: string) => ActivityRun | undefined,
  now: number, locale: string, terminal?: LiveActivityTerminal,
): LiveActivityPushEvent | undefined {
  const waiting = pending.filter(item => item.expiresAt > now && isUuid(item.sessionId) && isOpaqueKey(item.interactionId))
    .sort((a, b) => a.kind === b.kind ? a.expiresAt - b.expiresAt : a.kind === "approval" ? -1 : 1);
  const item = waiting[0];
  if (item) return {
    event: "update", state: item.kind === "approval" ? "waiting_approval" : "waiting_question",
    sessionId: item.sessionId, interactionId: item.interactionId, expiresAt: item.expiresAt,
    countdownFrom: item.createdAt, pendingCount: Math.min(waiting.length - 1, 99),
    startedAt: activeRun(item.sessionId)?.startedAt ?? item.createdAt, locale,
  };
  const run = activeRun();
  if (run) return { event: "update", state: "running", ...run, staleAt: now + 90_000, locale };
  if (terminal && isUuid(terminal.sessionId)) return { event: "end", ...terminal, dismissAfterSeconds: 15, locale };
}

type SelectEvent = (now: number, locale: string) => LiveActivityPushEvent | undefined;
type Registration = ReturnType<PushDevices["list"]>[number];

interface Queue {
  controller: AbortController;
  running: boolean;
  lastTimestamp: number;
  next: SelectEvent | undefined;
}

export class LiveActivityPush {
  readonly #registry = new LiveActivityRegistry();
  readonly #queues = new Map<string, Queue>();
  readonly #pruneTimer: NodeJS.Timeout;
  #removedTimestamp = 0;
  #closed = false;

  constructor(
    private readonly devices: PushDevices,
    private readonly gatewayUrl: string,
    private readonly fetchFn: typeof fetch = fetch,
    private readonly clock: () => number = Date.now,
  ) {
    this.#pruneTimer = setInterval(() => this.#prune(this.clock()), 60_000).unref();
  }

  register(registration: LiveActivityRegistration): boolean {
    if (this.#closed) return false;
    const now = this.clock();
    this.#prune(now);
    return this.#registry.upsert(registration, now);
  }

  remove(deviceId: string, activityId?: string): void {
    if (this.#registry.remove(deviceId, activityId)) this.#cancelQueue(deviceId.toLowerCase());
  }

  publish(select: SelectEvent, targetDeviceId?: string): void {
    if (this.#closed) return;
    const now = this.clock();
    const target = targetDeviceId?.toLowerCase();
    this.#prune(now);
    for (const { deviceId, locale } of this.#registry.list(now)) {
      if (target !== undefined && deviceId !== target) continue;
      // A late resolution can have no state to publish after a run's terminal event is queued.
      if (!select(now, locale)) continue;
      let queue = this.#queues.get(deviceId);
      if (!queue) {
        // Switching between direct and Relay can delete and re-register the same activity.
        // An old request might already have reached APNs, even if the local fetch was aborted.
        queue = { controller: new AbortController(), running: false, lastTimestamp: this.#removedTimestamp, next: undefined };
        this.#queues.set(deviceId, queue);
      }
      queue.next = select;
      if (!queue.running) void this.#drain(deviceId, queue);
    }
  }

  close(): void {
    this.#closed = true;
    clearInterval(this.#pruneTimer);
    for (const deviceId of this.#queues.keys()) this.#cancelQueue(deviceId);
    this.#registry.prune(Infinity);
  }

  #prune(now: number): void {
    for (const deviceId of this.#registry.prune(now)) this.#cancelQueue(deviceId);
  }

  #cancelQueue(deviceId: string): void {
    const queue = this.#queues.get(deviceId);
    if (!queue) return;
    queue.next = undefined;
    this.#removedTimestamp = Math.max(this.#removedTimestamp, queue.lastTimestamp);
    queue.controller.abort();
    this.#queues.delete(deviceId);
  }

  async #drain(deviceId: string, queue: Queue): Promise<void> {
    queue.running = true;
    const { signal } = queue.controller;
    try {
      while (queue.next && !signal.aborted) {
        const now = this.clock();
        const activity = this.#registry.list(now).find(entry => entry.deviceId === deviceId);
        if (!activity) { this.remove(deviceId); return; }
        const timestamp = Math.max(Math.floor(now / 1000) * 1000, queue.lastTimestamp + 1000);
        const wait = timestamp - (now + CLOCK_SKEW_MS - TIMESTAMP_HEADROOM_MS);
        if (wait > 0) {
          // Hold the latest projection until another whole second fits in the gateway's skew window.
          await delay(Math.min(wait, 1000), undefined, { signal, ref: false });
          continue;
        }
        const select = queue.next;
        queue.next = undefined;
        const device = this.devices.list(now).find(entry => entry.deviceId.toLowerCase() === deviceId && entry.environment === activity.environment);
        const event = device && parseLiveActivityPushEvent(select(now, activity.locale));
        if (!device || !event) continue;
        queue.lastTimestamp = timestamp;
        await this.#send(activity, device, event, timestamp, signal);
      }
    } catch {
      if (!signal.aborted) console.warn("Live Activity push failed");
    } finally {
      queue.running = false;
    }
  }

  async #send(activity: LiveActivity, device: Registration, event: LiveActivityPushEvent, timestamp: number, signal: AbortSignal): Promise<void> {
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), 8_000).unref();
    const clearTimer = () => clearTimeout(timer);
    signal.addEventListener("abort", clearTimer, { once: true });
    try {
      const response = await this.fetchFn(`${this.gatewayUrl}/v1/live-activity`, {
        method: "POST", headers: { "Content-Type": "application/json" }, redirect: "error",
        body: JSON.stringify(this.devices.liveActivityProof(device, activity.token, event, timestamp)),
        signal: AbortSignal.any([signal, timeout.signal]),
      });
      if (response.status === 410 || response.status === 401) {
        const body: unknown = await response.json();
        if (signal.aborted || !isRecord(body)) return;
        if (response.status === 410 && body.error === "invalid_activity" && (
          (body.apnsStatus === 410 && body.reason === "Unregistered") ||
          (body.apnsStatus === 400 && body.reason === "BadDeviceToken")
        )) {
          if (this.#registry.removeInvalid(activity)) this.#cancelQueue(activity.deviceId);
          return;
        }
        if (response.status === 401 && body.error === "invalid_credential") {
          await this.devices.removeInvalid(device);
          return;
        }
      } else {
        await response.body?.cancel();
      }
      if (!response.ok && !signal.aborted) console.warn(`Live Activity push failed: HTTP ${response.status}`);
    } catch {
      if (!signal.aborted) console.warn("Live Activity push failed");
    } finally {
      clearTimer();
      signal.removeEventListener("abort", clearTimer);
    }
  }
}
