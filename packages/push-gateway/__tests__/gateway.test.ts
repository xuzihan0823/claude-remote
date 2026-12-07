import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { once } from "node:events";
import { request } from "node:http";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { issueCredential } from "../src/auth.ts";
import { createApnsClient, MAX_INTERACTION_TTL_MS } from "../src/apns.ts";
import type { ApnsMessage, ApnsResult } from "../src/apns.ts";
import { isOpaqueKey, isRecord, liveActivitySigningInput, parseRegistrationCredential, pushSigningInput } from "../src/protocol.ts";
import type { LiveActivityPushEvent, PushBinding, PushDevice, PushEvent } from "../src/protocol.ts";
import { createGateway } from "../src/server.ts";

const secret = randomBytes(32);
const start = 1_800_000_000_123;
const day = 86_400_000;
const temporaryKey = () => randomBytes(18).toString("base64url");
const run: PushEvent = { kind: "run_done", sessionId: randomUUID(), locale: "zh" };
const clientIP = (host: number) => ({ "X-Push-Client-IP": `203.0.113.${host}` });

type Options = Parameters<typeof createGateway>[0];

function registration(overrides: Partial<PushBinding> = {}): { binding: PushBinding; key: KeyObject } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    binding: {
      deviceId: randomUUID(), token: randomBytes(32).toString("hex"), environment: "sandbox",
      hostKey: publicKey.export({ type: "spki", format: "der" }).toString("base64url"), ...overrides,
    },
    key: privateKey,
  };
}

async function gateway(t: TestContext, options: Partial<Options> = {}) {
  const clock = { time: start };
  const messages: { device: PushDevice; message: ApnsMessage }[] = [];
  const server = createGateway({
    credentialSecret: secret, now: () => clock.time, ...options,
    send: (device, message) => {
      messages.push({ device, message });
      return options.send?.(device, message) ?? Promise.resolve({ status: 200 });
    },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    return closed.then(() => undefined);
  });
  const address = server.address();
  assert(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const post = async (path: string, body: unknown, headers?: Record<string, string>) => {
    const res = await fetch(`${origin}/v1/${path}`, {
      method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
    });
    assert.equal(res.headers.get("cache-control"), "no-store");
    const json: unknown = await res.json();
    return { status: res.status, json };
  };
  return { clock, messages, origin, post };
}

function proof(credential: string, key: KeyObject, timestamp = start, event = run, nonce = temporaryKey()) {
  const unsigned = { credential, event, timestamp, nonce };
  return { ...unsigned, signature: sign(null, Buffer.from(pushSigningInput(unsigned)), key).toString("base64url") };
}

const activityToken = "ab".repeat(160);
const activity: LiveActivityPushEvent = {
  event: "update", state: "running", sessionId: run.sessionId, startedAt: start - 123, staleAt: start + 90_000, locale: "zh-Hant",
};

function activityProof(credential: string, key: KeyObject, timestamp = start + 1000, token = activityToken, nonce = temporaryKey()) {
  const unsigned = { credential, activityToken: token, event: activity, timestamp, nonce };
  return { ...unsigned, signature: sign(null, Buffer.from(liveActivitySigningInput(unsigned)), key).toString("base64url") };
}

function apnsProof(message: ApnsMessage | undefined) {
  assert(message && "pushProof" in message.payload);
  const value = message.payload.pushProof;
  assert(isRecord(value) && isOpaqueKey(value.challengeId) && isOpaqueKey(value.nonce));
  return { challengeId: value.challengeId, nonce: value.nonce };
}

function expectError(actual: { status: number; json: unknown }, status: number, error: string) {
  assert.deepEqual(actual, { status, json: { error } });
}

test("Live Activity uses a verified normal-device lease and a separately signed activity token", async t => {
  const g = await gateway(t);
  const { key, binding } = registration({ environment: "production" });
  const { credential } = issueCredential(secret, binding, start);
  const live = activityProof(credential, key);
  const normal = proof(credential, key, start, run, live.nonce);
  expectError(await g.post("push", live), 400, "invalid_request");
  expectError(await g.post("live-activity", normal), 400, "invalid_request");
  expectError(await g.post("live-activity", { ...live, signature: normal.signature }), 401, "unauthorized");
  expectError(await g.post("push", { ...normal, signature: live.signature }), 401, "unauthorized");
  expectError(await g.post("live-activity", { ...live, activityToken: "de".repeat(160) }), 401, "unauthorized");
  expectError(await g.post("live-activity", activityProof(credential, key, start + 60_001)), 401, "unauthorized");
  expectError(await g.post("live-activity", { ...live, event: { ...activity, title: "raw text" } }), 400, "invalid_request");
  expectError(await g.post("live-activity", { ...live, topic: "com.example.other" }), 400, "invalid_request");
  assert.equal(g.messages.length, 0);
  assert.deepEqual(await g.post("live-activity", live), { status: 200, json: { ok: true } });
  expectError(await g.post("live-activity", live), 401, "unauthorized");
  expectError(await g.post("push", normal), 401, "unauthorized");
  assert.equal(g.messages.length, 1);
  assert.deepEqual(g.messages[0]?.device, { deviceId: binding.deviceId, token: activityToken, environment: "production" });
  assert.equal(g.messages[0]?.message.type, "liveactivity");
  const payload = g.messages[0]?.message.payload;
  assert(isRecord(payload) && isRecord(payload.aps));
  assert.equal(payload.aps.timestamp, Math.floor(live.timestamp / 1000));
});

test("Live Activity distinguishes invalid APNs activities from invalid leases and other APNs failures", async t => {
  let result: ApnsResult = { status: 410, reason: "Unregistered" };
  const g = await gateway(t, { send: async () => result });
  const { key, binding } = registration();
  const { credential } = issueCredential(secret, binding, start);
  const invalid = issueCredential(randomBytes(32), binding, start).credential;
  expectError(await g.post("live-activity", activityProof(invalid, key)), 401, "invalid_credential");
  assert.equal(g.messages.length, 0);
  for (const { status: apnsStatus, reason } of [{ status: 410, reason: "Unregistered" }, { status: 400, reason: "BadDeviceToken" }]) {
    result = { status: apnsStatus, reason };
    assert.deepEqual(await g.post("live-activity", activityProof(credential, key)), {
      status: 410, json: { error: "invalid_activity", apnsStatus, reason },
    });
    assert.deepEqual(await g.post("push", proof(credential, key)), {
      status: 410, json: { error: "invalid_device", apnsStatus, reason },
    });
  }
  result = { status: 400, reason: "TopicDisallowed" };
  expectError(await g.post("live-activity", activityProof(credential, key)), 502, "push_unavailable");
});

test("Live Activity shares push intake and device limits and rate-limits a reused activity token across devices", async t => {
  const first = registration();
  const second = registration();
  const firstCredential = issueCredential(secret, first.binding, start).credential;
  const secondCredential = issueCredential(secret, second.binding, start).credential;
  const intake = await gateway(t, { limits: { pushIntakeGlobal: 1 } });
  expectError(await intake.post("live-activity", {}), 400, "invalid_request");
  expectError(await intake.post("push", {}), 429, "rate_limited");
  const perDevice = await gateway(t, { limits: { pushPerDevice: 1 } });
  assert.equal((await perDevice.post("live-activity", activityProof(firstCredential, first.key))).status, 200);
  expectError(await perDevice.post("push", proof(firstCredential, first.key)), 429, "rate_limited");
  expectError(await perDevice.post("live-activity", activityProof(secondCredential, second.key)), 429, "rate_limited");
  assert.equal((await perDevice.post("live-activity", activityProof(secondCredential, second.key, start, "cd".repeat(160)))).status, 200);
});

test("APNs is the only nonce channel, redemption is one-time, and a credential survives a process restart", async t => {
  const g = await gateway(t);
  const { binding, key } = registration();
  const result = await g.post("challenges", binding);
  const { challengeId, nonce } = apnsProof(g.messages[0]?.message);
  assert.deepEqual(result, { status: 200, json: { challengeId } });
  assert.deepEqual(g.messages[0]?.message, {
    type: "background", priority: 5, expiration: 0,
    payload: { aps: { "content-available": 1 }, pushProof: { challengeId, nonce } },
  });
  expectError(await g.post("credentials", { challengeId, nonce: temporaryKey() }), 401, "unauthorized");
  expectError(await g.post("credentials", { challengeId: temporaryKey(), nonce }), 401, "unauthorized");
  const outcomes = await Promise.all([
    g.post("credentials", { challengeId, nonce }),
    g.post("credentials", { challengeId, nonce }),
  ]);
  assert.deepEqual(outcomes.map(r => r.status).sort(), [200, 401]);
  const response = outcomes.find(r => r.status === 200)?.json;
  assert(isRecord(response) && typeof response.credential === "string");
  const { credential, expiresAt } = response;
  assert.equal(expiresAt, start + 90 * day);
  assert.deepEqual(parseRegistrationCredential(credential), { ...binding, expiresAt });
  const [claims, tag] = credential.split(".");
  assert(claims);
  assert.equal(tag, createHmac("sha256", secret).update(claims, "ascii").digest("base64url"));
  const restarted = await gateway(t);
  assert.deepEqual(await restarted.post("push", proof(credential, key)), { status: 200, json: { ok: true } });
  g.clock.time = start + 1;
  await g.post("challenges", binding);
  const expired = apnsProof(g.messages[1]?.message);
  g.clock.time += 90_000;
  expectError(await g.post("credentials", expired), 401, "unauthorized");
});

test("strict routes and input never allow caller copy, URLs, topics or malformed host keys", async t => {
  const g = await gateway(t);
  const { binding, key } = registration({ environment: "production" });
  const { credential } = issueCredential(secret, binding, start);
  assert.equal((await fetch(g.origin)).status, 404);
  expectError(await g.post("challenges?test=1", binding), 404, "not_found");
  expectError(await g.post("challenges", { ...binding, topic: "com.example.other" }), 400, "invalid_request");
  expectError(await g.post("challenges", { ...binding, environment: "staging" }), 400, "invalid_request");
  expectError(await g.post("challenges", { ...binding, hostKey: Buffer.alloc(44).toString("base64url") }), 400, "invalid_request");
  expectError(await g.post("credentials", { challengeId: temporaryKey(), nonce: temporaryKey(), token: binding.token }), 400, "invalid_request");
  expectError(await g.post("push", { ...proof(credential, key), url: "https://example.com" }), 400, "invalid_request");
  expectError(await g.post("push", { ...proof(credential, key), event: { ...run, title: "private", body: "private" } }), 400, "invalid_request");
  expectError(await g.post("push", proof(credential, key), { "content-type": "text/plain" }), 400, "invalid_request");
  expectError(await g.post("push", "x".repeat(5000)), 413, "invalid_request");
  const chunked = await new Promise<number | undefined>((resolve, reject) => {
    const req = request(`${g.origin}/v1/push`, { method: "POST", headers: { "content-type": "application/json" } }, res => {
      res.resume();
      res.once("end", () => resolve(res.statusCode));
    });
    req.once("error", reject);
    req.write("x".repeat(3000));
    req.end("x".repeat(3000));
  });
  assert.equal(chunked, 413);
  assert.equal(g.messages.length, 0);
});

test("gateway notifications expose only fixed localized copy and event identifiers with correct APNs options", async t => {
  const g = await gateway(t);
  const { binding, key } = registration({ environment: "production" });
  const { credential } = issueCredential(secret, binding, start);
  const interactionId = temporaryKey();
  const expiresAt = start + 30_456;
  const approval: PushEvent = { ...run, kind: "approval", interactionId, expiresAt };
  const question: PushEvent = { ...approval, kind: "question", locale: "en" };
  const runError: PushEvent = { ...run, kind: "run_error", locale: "en" };
  const events = [approval, question, run, runError];
  const copy = ["有一项操作需要你批准。", "A question needs your answer.", "会话已完成。", "A session could not finish."];
  for (const [index, event] of events.entries()) {
    const signed = proof(credential, key, start, event);
    const body = index === 0 ? { ...signed, event: { ...event, locale: undefined } } : signed;
    assert.equal((await g.post("push", body)).status, 200);
    const actual = g.messages[index];
    assert.equal(actual?.device.environment, "production");
    assert.equal(actual?.device.token, binding.token);
    const interaction = "interactionId" in event;
    assert.deepEqual(actual?.message, {
      type: "alert", priority: 10, expiration: Math.floor((interaction ? expiresAt : start + 3_600_000) / 1000),
      collapseId: interaction ? interactionId : run.sessionId,
      payload: {
        aps: {
          alert: { title: "Claude Remote", body: copy[index] },
          "thread-id": run.sessionId,
          "interruption-level": interaction ? "time-sensitive" : "active",
        },
        kind: event.kind,
        sessionId: run.sessionId,
        ...(interaction ? { interactionId } : {}),
        url: interaction ? `claude-remote://approval/${interactionId}?session=${run.sessionId}` : `claude-remote://session/${run.sessionId}`,
      },
    });
  }
  for (const expiresAt of [start, start + MAX_INTERACTION_TTL_MS + 1]) {
    expectError(await g.post("push", proof(credential, key, start, { ...approval, expiresAt })), 400, "invalid_request");
  }
  assert.equal(g.messages.length, 4);
});

test("invalid leases, signatures, tampering, skew and same-host replay are denied", async t => {
  const g = await gateway(t);
  const { binding, key } = registration();
  const { credential } = issueCredential(secret, binding, start);
  const differentSecret = issueCredential(randomBytes(32), binding, start).credential;
  const expired = issueCredential(secret, binding, start - 90 * day).credential;
  for (const invalid of [differentSecret, expired, `${credential[0] === "A" ? "B" : "A"}${credential.slice(1)}`]) {
    expectError(await g.post("push", proof(invalid, key)), 401, "invalid_credential");
  }
  expectError(await g.post("push", proof(credential, registration().key)), 401, "unauthorized");
  expectError(await g.post("push", { ...proof(credential, key), event: { ...run, kind: "run_error" } }), 401, "unauthorized");
  expectError(await g.post("push", proof(credential, key, start + 60_001)), 401, "unauthorized");
  expectError(await g.post("push", proof(credential, key, start - 60_001)), 401, "unauthorized");
  expectError(await g.post("push", { ...proof(credential, key), nonce: "" }), 400, "invalid_request");
  assert.equal((await g.post("push", proof(credential, key, start - 60_000))).status, 200);
  const future = proof(credential, key, start + 60_000);
  const sent = await Promise.all([g.post("push", future), g.post("push", future)]);
  assert.deepEqual(sent.map(r => r.status).sort(), [200, 401]);
  g.clock.time = start + 120_000;
  expectError(await g.post("push", future), 401, "unauthorized");
  const differentLease = issueCredential(secret, { ...binding, deviceId: randomUUID() }, start).credential;
  expectError(await g.post("push", proof(differentLease, key, g.clock.time, run, future.nonce)), 401, "unauthorized");
  g.clock.time++;
  assert.equal((await g.post("push", proof(differentLease, key, g.clock.time, run, future.nonce))).status, 200);
  assert.equal(g.messages.length, 3);
});

test("an unconfigured APNs environment is unavailable without dialing or invalidating a device", async t => {
  let dials = 0;
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const apns = createApnsClient({
    topic: "com.example.app", keys: { sandbox: { teamId: "EXAMPLE000", keyId: "EXAMPLE001", privateKey } },
  }, { connect: () => { dials++; throw new Error("unexpected dial"); } });
  t.after(apns.close);
  const g = await gateway(t, { send: apns.send });
  const { binding, key } = registration({ environment: "production" });
  const { credential } = issueCredential(secret, binding, start);
  expectError(await g.post("challenges", binding), 502, "push_unavailable");
  expectError(await g.post("push", proof(credential, key)), 502, "push_unavailable");
  assert.equal(dials, 0);
});

test("only exact APNs status/reason pairs invalidate a device, and an upstream failure does not reopen a nonce", async t => {
  let next: ApnsResult | Error = { status: 410, reason: "Unregistered" };
  const g = await gateway(t, { send: async () => { if (next instanceof Error) throw next; return next; } });
  const { binding, key } = registration();
  const { credential } = issueCredential(secret, binding, start);
  const invalid = { status: 410, json: { error: "invalid_device", apnsStatus: 410, reason: "Unregistered" } };
  assert.deepEqual(await g.post("challenges", binding), invalid);
  expectError(await g.post("credentials", apnsProof(g.messages[0]?.message)), 401, "unauthorized");
  assert.deepEqual(await g.post("push", proof(credential, key)), invalid);
  next = { status: 400, reason: "BadDeviceToken" };
  assert.deepEqual(await g.post("push", proof(credential, key)), {
    status: 410, json: { error: "invalid_device", apnsStatus: 400, reason: "BadDeviceToken" },
  });
  for (const result of [{ status: 410 }, { status: 400, reason: "Unregistered" }, { status: 410, reason: "private-detail" },
    { status: 403, reason: "ExpiredProviderToken" }, new Error("private-detail")]) {
    next = result;
    const signed = proof(credential, key);
    expectError(await g.post("push", signed), 502, "push_unavailable");
    expectError(await g.post("push", signed), 401, "unauthorized");
  }
});

test("source/global limits precede auth and an explicitly trusted local proxy requires exactly one IP", async t => {
  const direct = await gateway(t, { limits: { preauthSource: 1 } });
  expectError(await direct.post("challenges", {}, clientIP(1)), 400, "invalid_request");
  expectError(await direct.post("challenges", {}, clientIP(2)), 429, "rate_limited");
  const proxy = await gateway(t, { trustProxy: true, limits: { preauthGlobal: 2, preauthSource: 1 } });
  expectError(await proxy.post("challenges", {}), 400, "invalid_request");
  expectError(await proxy.post("challenges", {}, { ...clientIP(1), "x-push-client-ip": "203.0.113.2" }), 400, "invalid_request");
  expectError(await proxy.post("credentials", {}, { "X-Push-Client-IP": "2001:db8::1" }), 400, "invalid_request");
  expectError(await proxy.post("challenges", {}, { "X-Push-Client-IP": "2001:0db8:0:0:0:0:0:1" }), 429, "rate_limited");
  expectError(await proxy.post("credentials", {}, clientIP(2)), 400, "invalid_request");
  expectError(await proxy.post("challenges", {}, clientIP(3)), 429, "rate_limited");
  const full = await gateway(t, { trustProxy: true, limits: { rateCapacity: 2 } });
  expectError(await full.post("challenges", {}, clientIP(1)), 400, "invalid_request");
  expectError(await full.post("challenges", {}, clientIP(2)), 429, "rate_limited");
});

test("untrusted registration device limits cannot be reset by changing IP, host key, ID or token alone", async t => {
  const g = await gateway(t, { trustProxy: true, limits: { challengesPerDevice: 1, redemptionsPerDevice: 1 } });
  const { binding } = registration();
  const hostKey = registration().binding.hostKey;
  assert.equal((await g.post("challenges", binding, clientIP(1))).status, 200);
  expectError(await g.post("challenges", { ...binding, hostKey }, clientIP(2)), 429, "rate_limited");
  expectError(await g.post("challenges", { ...binding, deviceId: binding.deviceId.toUpperCase(), token: registration().binding.token }, clientIP(2)), 429, "rate_limited");
  expectError(await g.post("challenges", { ...binding, deviceId: randomUUID(), hostKey }, clientIP(2)), 429, "rate_limited");
  const delivery = apnsProof(g.messages[0]?.message);
  expectError(await g.post("credentials", { ...delivery, nonce: temporaryKey() }, clientIP(1)), 401, "unauthorized");
  expectError(await g.post("credentials", delivery, clientIP(2)), 429, "rate_limited");
  g.clock.time += 60_000;
  assert.equal((await g.post("credentials", delivery, clientIP(2))).status, 200);
});

test("authenticated rates apply separately to host, device and global sends", async t => {
  const g = await gateway(t, { limits: { pushPerDevice: 1, pushPerHost: 1, pushGlobal: 3 } });
  const a = registration();
  const b = registration();
  const send = (binding: PushBinding, key: KeyObject) => g.post("push", proof(issueCredential(secret, binding, start).credential, key, g.clock.time));
  assert.equal((await send(a.binding, a.key)).status, 200);
  expectError(await send({ ...b.binding, hostKey: a.binding.hostKey }, a.key), 429, "rate_limited");
  expectError(await send({ ...a.binding, hostKey: b.binding.hostKey }, b.key), 429, "rate_limited");
  assert.equal((await send(b.binding, b.key)).status, 200);
  const c = registration();
  const d = registration();
  assert.equal((await send(c.binding, c.key)).status, 200);
  expectError(await send(d.binding, d.key), 429, "rate_limited");
  g.clock.time += 60_000;
  assert.equal((await send(d.binding, d.key)).status, 200);
});

test("APNs concurrency, pending challenges and replay storage fail closed at capacity", async t => {
  let resolveSend!: (result: ApnsResult) => void;
  const pending = new Promise<ApnsResult>(resolve => { resolveSend = resolve; });
  let started!: () => void;
  const sending = new Promise<void>(resolve => { started = resolve; });
  const g = await gateway(t, {
    limits: { apnsConcurrency: 1, challengeCapacity: 1, replayCapacity: 1 },
    send: () => { started(); return pending; },
  });
  const { binding, key } = registration();
  const first = g.post("challenges", binding);
  let challenge;
  try {
    await sending;
    challenge = apnsProof(g.messages[0]?.message);
    expectError(await g.post("credentials", challenge), 401, "unauthorized");
    expectError(await g.post("challenges", registration().binding), 503, "push_unavailable");
  } finally {
    resolveSend({ status: 200 });
  }
  assert.equal((await first).status, 200);
  expectError(await g.post("challenges", registration().binding), 503, "push_unavailable");
  assert.equal((await g.post("credentials", challenge)).status, 200);
  assert.equal((await g.post("challenges", binding)).status, 200);
  const { credential } = issueCredential(secret, binding, start);
  const signed = proof(credential, key);
  assert.equal((await g.post("push", signed)).status, 200);
  expectError(await g.post("push", proof(credential, key)), 503, "push_unavailable");
  expectError(await g.post("push", signed), 401, "unauthorized");
  assert.equal(g.messages.length, 3);
});
