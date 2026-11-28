import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { PushDevice, PushEvent } from "@claude-remote/push-gateway/protocol";
import { issueCredential } from "../../push-gateway/src/auth.ts";
import { loadConfig } from "../src/config.js";
import { createApnsNotifier } from "../src/run/apns-notifier.js";
import { PushDevices } from "../src/run/push-devices.js";

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "remote-push-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, ".data", "push-devices.json");
  const [devices, openedConcurrently] = await Promise.all([PushDevices.open(path), PushDevices.open(path)]);
  assert.equal(openedConcurrently.hostKey, devices.hostKey);
  const secret = randomBytes(32);
  const device: PushDevice = { deviceId: randomUUID(), token: "ab".repeat(32), environment: "sandbox" };
  const credential = (target = device, time = Date.now(), hostKey = devices.hostKey) =>
    issueCredential(secret, { ...target, hostKey }, time).credential;
  return { path, devices, device, credential };
}

test("push registry persists host identity and atomically serializes upserts; installed token/environment is unique", async (t) => {
  const { path, devices, device, credential } = await fixture(t);
  const other = { ...device, deviceId: randomUUID(), token: "ef".repeat(32) };
  assert.deepEqual(await Promise.all([devices.upsert(device, credential()), devices.upsert(other, credential(other))]), ["ok", "ok"]);
  const restored = await PushDevices.open(path);
  assert.equal(restored.hostKey, devices.hostKey);
  assert.equal(restored.list().length, 2);
  assert.equal(restored.matches(device), true);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal(restored.matches({ ...device, environment: "production" }), false);
  const sameToken = { ...device, deviceId: randomUUID() };
  assert.equal(await restored.upsert(sameToken, credential(sameToken)), "ok");
  assert.equal(restored.list().length, 2);
  assert.equal(restored.matches(device), false);
  assert.equal(restored.matches(sameToken), true);
});

test("push registry rejects mismatches, refuses stale replacement and advertises renewal before expiry", async (t) => {
  const { device, devices, credential } = await fixture(t);
  const now = Date.now();
  assert.equal(await devices.upsert(device, credential({ ...device, environment: "production" })), "invalid");
  assert.equal(await devices.upsert(device, credential(device, now, "not-a-host-key")), "invalid");
  assert.equal(await devices.upsert(device, credential(device, now - 100 * 86400_000)), "invalid");
  const renewal = credential(device, now - 80 * 86400_000);
  assert.equal(await devices.upsert(device, renewal), "ok");
  assert.equal(devices.matches(device), false);
  assert.equal(devices.list().length, 1);
  const latest = credential(device, now);
  assert.equal(await devices.upsert(device, latest), "ok");
  assert.equal(await devices.upsert(device, renewal), "invalid");
  assert.equal(devices.matches(device), true);
  assert.equal(devices.list(now + 91 * 86400_000).length, 0);
});

const run: PushEvent = { kind: "run_done", sessionId: randomUUID(), locale: "zh" };

function json(status: number, body: object) {
  return new Response(JSON.stringify(body), { status });
}

test("invalid-device feedback cannot delete a token that rotated during send", async (t) => {
  const { device, devices, credential } = await fixture(t);
  assert.equal(await devices.upsert(device, credential()), "ok");
  const rotated = { ...device, token: "cd".repeat(32) };
  const notify = createApnsNotifier(devices, "https://push.example.com", async (_url, init) => {
    assert.equal(init?.redirect, "error");
    assert.equal(await devices.upsert(rotated, credential(rotated)), "ok");
    return json(410, { error: "invalid_device", apnsStatus: 400, reason: "BadDeviceToken" });
  });
  await notify(run);
  assert.equal(devices.matches(rotated), true);
  const invalidate = createApnsNotifier(devices, "https://push.example.com", async () =>
    json(410, { error: "invalid_device", apnsStatus: 400, reason: "BadDeviceToken" }));
  await invalidate(run);
  assert.deepEqual(devices.list(), []);
});

test("expired approval is skipped; timeout/failure only warns and leaves the device intact", async (t) => {
  const { device, devices, credential } = await fixture(t);
  await devices.upsert(device, credential());
  let sends = 0;
  const warnings = t.mock.method(console, "warn", () => undefined);
  const notify = createApnsNotifier(devices, "https://push.example.com", async (_url, init) => {
    sends++;
    const embedded = String(init?.body);
    assert.doesNotMatch(embedded, /body|title|prompt/);
    return await new Promise<Response>((resolve) => {
      const guard = setTimeout(() => resolve(json(500, {})), 3000);
      init?.signal?.addEventListener("abort", () => {
        clearTimeout(guard);
        resolve(json(503, {}));
      }, { once: true });
    });
  }, 20);
  await notify({ ...run, kind: "question", interactionId: randomBytes(18).toString("base64url"), expiresAt: Date.now() - 1 });
  assert.equal(sends, 0);
  await notify(run);
  assert.equal(sends, 1);
  assert.equal(warnings.mock.calls[0]?.arguments[0], "APNs notification failed: HTTP 503");
  assert.equal(devices.matches(device), true);
});

test("daemon push config defaults to zh and validates origin and locale", () => {
  assert.equal(loadConfig({ BRIDGE_TOKEN: "test" }).notifyLocale, "zh");
  const config = loadConfig({ BRIDGE_TOKEN: "test", PUSH_GATEWAY_URL: "https://push.example.com/", NOTIFY_LOCALE: "en" });
  assert.equal(config.pushGatewayUrl, "https://push.example.com");
  assert.equal(config.notifyLocale, "en");
  assert.equal(loadConfig({ BRIDGE_TOKEN: "test", PUSH_GATEWAY_URL: "off" }).pushGatewayUrl, undefined);
  for (const url of ["http://push.example.com", "https://push.example.com/push", "https://push.example.com?next=1"]) {
    assert.throws(() => loadConfig({ BRIDGE_TOKEN: "test", PUSH_GATEWAY_URL: url }), /PUSH_GATEWAY_URL/);
  }
  assert.throws(() => loadConfig({ BRIDGE_TOKEN: "test", NOTIFY_LOCALE: "fr" }), /NOTIFY_LOCALE/);
});
