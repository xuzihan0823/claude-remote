import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { CLOCK_SKEW_MS, parseLiveActivityPushProof, type LiveActivityPushProof } from "@claude-remote/push-gateway/protocol";
import { importHostKey, issueCredential, verifyLiveActivityProof } from "../../push-gateway/src/auth.ts";
import {
  LiveActivityPush, LiveActivityRegistry, projectLiveActivity, type LiveActivityRegistration, type LiveActivityTerminal,
} from "../src/run/live-activity-push.js";
import { PushDevices } from "../src/run/push-devices.js";

const deviceId = randomUUID();
const sessionId = randomUUID();
const activity: LiveActivityRegistration = {
  deviceId, activityId: "island", environment: "sandbox", locale: "zh-Hant", token: "ab".repeat(160),
};
const now = Math.floor(Date.now() / 1000) * 1000;
const running = (time: number, locale: string) => ({
  event: "update", state: "running", sessionId, startedAt: now - 1000, staleAt: time + 90_000, locale,
} as const);
const ended = (time: number, locale: string) => ({
  event: "end", state: "done", detail: "", sessionId, startedAt: now - 1000, endedAt: time, dismissAfterSeconds: 15, locale,
} as const);

async function sender(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "remote-live-activity-"));
  const devices = await PushDevices.open(join(directory, "push.json"));
  const key = importHostKey(devices.hostKey);
  assert(key);
  const clock = { now };
  const device = { deviceId, environment: "sandbox", token: "cd".repeat(32) } as const;
  const { credential } = issueCredential(randomBytes(32), { ...device, hostKey: devices.hostKey }, now);
  assert.equal(await devices.upsert(device, credential), "ok");
  const requests: { proof: LiveActivityPushProof; signal: AbortSignal; respond: (response: Response) => void }[] = [];
  const push = new LiveActivityPush(devices, "https://push.example.com", async (url, init) => {
    assert.equal(url, "https://push.example.com/v1/live-activity");
    assert.equal(init?.redirect, "error");
    const proof = parseLiveActivityPushProof(JSON.parse(String(init?.body)));
    const signal = init?.signal;
    assert(proof && signal && verifyLiveActivityProof(key, proof));
    return new Promise<Response>((respond, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      requests.push({ proof, signal, respond: (response) => {
        signal.removeEventListener("abort", abort);
        respond(response);
      } });
    });
  }, () => clock.now);
  t.after(async () => { push.close(); await rm(directory, { recursive: true, force: true }); });
  return { push, devices, device, credential, clock, requests };
}

const ok = () => new Response(null, { status: 200 });
const invalidActivity = () => Response.json({ error: "invalid_activity", apnsStatus: 400, reason: "BadDeviceToken" }, { status: 410 });

test("Live Activity registry caps registrations, prunes the nine-hour TTL and rejects stale removals", () => {
  const registry = new LiveActivityRegistry();
  assert.equal(registry.upsert(activity, now), true);
  for (let i = 1; i < 32; i++) assert.equal(registry.upsert({ ...activity, deviceId: randomUUID() }, now), true);
  assert.equal(registry.upsert({ ...activity, deviceId: randomUUID() }, now), false);
  const first = registry.list(now)[0];
  assert(first);
  const replacement = { ...activity, activityId: "replacement" };
  assert.equal(registry.upsert({ ...replacement, deviceId: deviceId.toUpperCase() }, now + 1), true);
  assert.equal(registry.removeInvalid(first), false);
  assert.equal(registry.remove(deviceId, activity.activityId), false);
  const expiresAt = now + 9 * 60 * 60_000;
  assert.equal(registry.prune(expiresAt).length, 31);
  assert.deepEqual(registry.list(expiresAt), [{ ...replacement, registeredAt: now + 1, expiresAt: expiresAt + 1 }]);
  assert.deepEqual(registry.prune(expiresAt + 1), [deviceId]);
  assert.equal(registry.remove(deviceId), false);
});

test("single-island projection filters expiry, sorts approvals ahead of questions and caps the waiting count", () => {
  const item = (kind: "question" | "approval", expiresAt: number) => ({
    sessionId, interactionId: randomBytes(18).toString("base64url"), kind, expiresAt, createdAt: now - 100,
  });
  const first = item("approval", now + 350);
  const later = item("approval", now + 650);
  const question = item("question", now + 50);
  const expired = item("approval", now);
  const startedAt = now - 1000;
  const activeRun = () => ({ sessionId, startedAt });
  const terminal: LiveActivityTerminal = { state: "error", detail: "approval_expired", sessionId, startedAt, endedAt: now };
  assert.deepEqual(projectLiveActivity([question, later, expired, first], activeRun, now, "ja", terminal), {
    event: "update", state: "waiting_approval", sessionId, interactionId: first.interactionId,
    expiresAt: first.expiresAt, countdownFrom: first.createdAt, pendingCount: 2, startedAt, locale: "ja",
  });
  const questions = Array.from({ length: 101 }, () => item("question", now + 200));
  const waiting = projectLiveActivity([question, ...questions], () => undefined, now, "en");
  assert(waiting && "interactionId" in waiting);
  assert.equal(waiting.state, "waiting_question");
  assert.equal(waiting.pendingCount, 99);
  assert.equal(waiting.startedAt, question.createdAt);
  assert.deepEqual(projectLiveActivity([expired], activeRun, now, "ja", terminal), running(now, "ja"));
  assert.deepEqual(projectLiveActivity([], () => undefined, now, "ja", terminal), {
    ...terminal, event: "end", dismissAfterSeconds: 15, locale: "ja",
  });
  assert.equal(projectLiveActivity([], () => undefined, now, "ja"), undefined);
});

test("one in-flight push keeps only the newest queued state and timestamps increase even after route re-registration", async t => {
  const { push, requests, clock } = await sender(t);
  assert.equal(push.register(activity), true);
  push.publish(running);
  push.publish((time, locale) => ({ ...running(time, locale), staleAt: time + 10_000 }));
  push.publish(ended);
  push.publish(() => undefined);
  assert.equal(requests.length, 1);
  requests[0]?.respond(ok());
  await setImmediate();
  assert.equal(requests.length, 2);
  assert.equal(requests[1]?.proof.event.event, "end");
  assert.equal(requests[1]?.proof.timestamp, now + 1000);
  assert.equal(requests[1]?.proof.event.locale, activity.locale);
  assert.notEqual(requests[0]?.proof.nonce, requests[1]?.proof.nonce);
  push.remove(deviceId, activity.activityId);
  assert.equal(requests[1]?.signal.aborted, true);
  push.register(activity);
  push.publish(running);
  const reRegistered = requests[2];
  assert(reRegistered);
  assert.equal(reRegistered.proof.timestamp, now + 2000);
  assert.equal(reRegistered.proof.timestamp % 1000, 0);
  assert(clock.now + CLOCK_SKEW_MS >= reRegistered.proof.timestamp);
  assert.equal(reRegistered.signal.aborted, false);
  push.publish(ended);
  push.close();
  assert.equal(reRegistered.signal.aborted, true);
  await setImmediate();
  assert.equal(requests.length, 3);
});

test("a structurally compatible event with additional text is rejected before contacting the gateway", async t => {
  const { push, requests } = await sender(t);
  push.register(activity);
  const sensitive = { ...running(now, "zh"), title: "private text" };
  push.publish(() => sensitive);
  assert.equal(requests.length, 0);
});

test("timestamp saturation defers and coalesces work until the clock leaves room inside gateway skew", { timeout: 5_000 }, async t => {
  const { push, requests, clock } = await sender(t);
  push.register(activity);
  for (let offset = 0; offset <= 55; offset++) {
    push.publish(running);
    const request = requests[offset];
    assert(request);
    assert.equal(request.proof.timestamp, now + offset * 1000);
    request.respond(ok());
    await setImmediate();
  }
  push.publish(running);
  push.publish(ended);
  assert.equal(requests.length, 56);
  clock.now += 1000;
  await new Promise(resolve => setTimeout(resolve, 1050));
  const latest = requests[56];
  assert(latest);
  assert.equal(latest.proof.timestamp, now + 56_000);
  assert.equal(latest.proof.event.event, "end");
  assert(clock.now + CLOCK_SKEW_MS >= latest.proof.timestamp);
  latest.respond(ok());
});

test("invalid_activity removes only the matching activity while invalid_credential evicts only its lease", async t => {
  const { push, requests, devices, device, credential } = await sender(t);
  push.register(activity);
  push.publish(running);
  const replacement = { ...activity, token: "bc".repeat(160) };
  push.register(replacement);
  push.publish(running);
  requests[0]?.respond(invalidActivity());
  await setImmediate();
  assert.equal(requests[1]?.proof.activityToken, replacement.token);
  requests[1]?.respond(invalidActivity());
  await setImmediate();
  assert.equal(devices.matches(device), true);
  push.publish(running);
  assert.equal(requests.length, 2);

  push.register(activity);
  push.publish(running);
  requests[2]?.respond(Response.json({ error: "invalid_credential" }, { status: 401 }));
  // PushDevices serializes the eviction with subsequent disk writes.
  for (let i = 0; devices.matches(device) && i < 200; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(devices.list(), []);
  assert.equal(await devices.upsert(device, credential), "ok");
  push.publish(running);
  assert.equal(requests[3]?.proof.activityToken, activity.token);
  requests[3]?.respond(ok());
});
