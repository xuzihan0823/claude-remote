import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { test } from "node:test";
import { liveActivityMessage, MAX_INTERACTION_TTL_MS } from "../src/apns.ts";
import { issueCredential, verifyLiveActivityProof, verifyProof } from "../src/auth.ts";
import {
  isApnsToken, isLiveActivityLocale, isLiveActivityToken, liveActivitySigningInput,
  parseLiveActivityPushEvent, parseLiveActivityPushProof, pushSigningInput,
  type LiveActivityPushEvent, type PushEvent,
} from "../src/protocol.ts";

const now = 1_800_000_000_543;
const sessionId = randomUUID();
const interactionId = randomBytes(18).toString("base64url");
const activityToken = "cd".repeat(160);
const waiting = {
  event: "update", state: "waiting_approval", sessionId, interactionId,
  expiresAt: now + 15_000, countdownFrom: now - 100, pendingCount: 2, startedAt: now - 1000, locale: "zh-Hant",
} as const satisfies LiveActivityPushEvent;
const running = {
  event: "update", state: "running", sessionId, startedAt: 0, staleAt: now + 90_000, locale: "ja",
} as const satisfies LiveActivityPushEvent;
const end = { event: "end", state: "error", detail: "approval_expired", sessionId, startedAt: 0,
  endedAt: now, dismissAfterSeconds: 15, locale: "ko" } as const satisfies LiveActivityPushEvent;

test("Live Activity wire events accept only minimal fields and support distinct ActivityKit tokens and locales", () => {
  for (const length of [16, 80, 160, 256]) assert.equal(isLiveActivityToken("ab".repeat(length)), true);
  for (const token of ["ab".repeat(15), "ab".repeat(257), "A0".repeat(80), "0".repeat(161), `${activityToken}\n`]) {
    assert.equal(isLiveActivityToken(token), false);
  }
  assert.equal(isApnsToken(activityToken), false);
  for (const locale of ["en", "ja", "ko", "zh-Hans", "zh-Hant"]) assert.equal(isLiveActivityLocale(locale), true);
  for (const locale of ["EN", "en-US", "zh-Hant-TW", null, "zh\n"]) assert.equal(isLiveActivityLocale(locale), false);
  for (const event of [waiting, running, end, { ...waiting, state: "waiting_question" }, { ...end, state: "done", detail: "" }]) {
    assert.deepEqual(parseLiveActivityPushEvent(event), event);
  }
  const { locale: _locale, ...withoutLocale } = waiting;
  assert.deepEqual(parseLiveActivityPushEvent(withoutLocale), { ...waiting, locale: "zh" });
  for (const event of [
    { ...waiting, interactionId: "only-opaque-keys" }, { ...waiting, sessionId: "../session" },
    { ...waiting, expiresAt: 0 }, { ...waiting, countdownFrom: 0.1 }, { ...waiting, pendingCount: 100 },
    { ...waiting, pendingCount: NaN }, { ...waiting, startedAt: -1 }, { ...waiting, locale: "en-US" },
    { ...running, staleAt: Infinity }, { ...running, staleAt: 0 }, { ...running, state: "done" },
    { ...end, endedAt: -1 }, { ...end, detail: "raw error" }, { ...end, dismissAfterSeconds: 61 },
    { ...end, dismissAfterSeconds: 0.5 }, { ...end, state: "running" },
  ]) assert.equal(parseLiveActivityPushEvent(event), undefined);
  for (const field of ["topic", "deepLink", "title", "toolName", "thinking", "response", "prompt", "error"]) {
    assert.equal(parseLiveActivityPushEvent({ ...waiting, [field]: "private text" }), undefined);
  }
});

test("Live Activity Ed25519 proofs bind the token, timestamps and event fields in an isolated signing domain", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const { credential } = issueCredential(randomBytes(32), {
    deviceId: randomUUID(), token: "ab".repeat(32), environment: "sandbox",
    hostKey: publicKey.export({ type: "spki", format: "der" }).toString("base64url"),
  }, now);
  const timestamp = now;
  const nonce = randomBytes(18).toString("base64url");
  const unsigned = { credential, activityToken, timestamp, nonce, event: waiting };
  const signInput = (input: string) => sign(null, Buffer.from(input), privateKey).toString("base64url");
  const signature = signInput(liveActivitySigningInput(unsigned));
  const proof = { ...unsigned, signature };
  assert.deepEqual(parseLiveActivityPushProof(proof), proof);
  assert.equal(verifyLiveActivityProof(publicKey, proof), true);
  assert.match(liveActivitySigningInput(unsigned), /^\["claude-remote\/live-activity\/v1",/);
  for (const mutated of [
    { ...proof, activityToken: "ef".repeat(160) }, { ...proof, timestamp: timestamp + 1000 },
    { ...proof, event: { ...waiting, countdownFrom: waiting.countdownFrom + 1 } },
    { ...proof, event: { ...waiting, pendingCount: 0 } }, { ...proof, event: { ...waiting, locale: "zh" } },
  ]) assert.equal(verifyLiveActivityProof(publicKey, mutated), false);
  const normal = { credential, timestamp, nonce, event: { kind: "run_done", sessionId, locale: "zh" } satisfies PushEvent };
  assert.equal(verifyProof(publicKey, { ...normal, signature }), false);
  assert.equal(verifyLiveActivityProof(publicKey, { ...proof, signature: signInput(pushSigningInput(normal)) }), false);
  for (const invalid of [{ ...proof, timestamp: 0 }, { ...proof, nonce: "bad" }, { ...proof, signature: "bad" },
    { ...proof, credential: "bad" }, { ...proof, activityToken: "bad" }, { ...proof, topic: "com.example.fake" }]) {
    assert.equal(parseLiveActivityPushProof(invalid), undefined);
  }
});

test("APNs Live Activity payloads carry all 15 Swift keys and use seconds only in the aps envelope", () => {
  const timestampMs = now + 1234;
  const timestamp = Math.floor(timestampMs / 1000);
  const blank = {
    stage: "", title: "", toolName: "", thinking: "", response: "", detail: "",
    startedAt: 0, endedAt: 0, expiresAt: 0, countdownFrom: 0, pendingCount: 0, staleAt: 0,
  };
  assert.deepEqual(liveActivityMessage(waiting, now, timestampMs), {
    type: "liveactivity", priority: 10, expiration: Math.floor(waiting.expiresAt / 1000),
    payload: { aps: { timestamp, event: "update", "stale-date": Math.floor(waiting.expiresAt / 1000), "content-state": {
      ...blank, state: "waiting_approval", locale: "zh-Hant", deepLink: `claude-remote://approval/${interactionId}?session=${sessionId}`,
      startedAt: waiting.startedAt, expiresAt: waiting.expiresAt, countdownFrom: waiting.countdownFrom,
      pendingCount: waiting.pendingCount, staleAt: waiting.expiresAt,
    } } },
  });
  const expiration = Math.floor((now + 10 * 60_000) / 1000);
  assert.deepEqual(liveActivityMessage(running, now), {
    type: "liveactivity", priority: 5, expiration,
    payload: { aps: { timestamp: Math.floor(now / 1000), event: "update", "stale-date": Math.floor(running.staleAt / 1000), "content-state": {
      ...blank, state: "running", locale: "ja", deepLink: `claude-remote://session/${sessionId}`, staleAt: running.staleAt,
    } } },
  });
  assert.deepEqual(liveActivityMessage(end, now, timestampMs), {
    type: "liveactivity", priority: 5, expiration,
    payload: { aps: { timestamp, event: "end", "dismissal-date": timestamp + 15, "content-state": {
      ...blank, state: "error", locale: "ko", deepLink: `claude-remote://session/${sessionId}`,
      detail: "approval_expired", endedAt: now,
    } } },
  });
  assert.equal(liveActivityMessage({ ...waiting, expiresAt: now }, now), undefined);
  assert.equal(liveActivityMessage({ ...waiting, expiresAt: now + MAX_INTERACTION_TTL_MS + 1 }, now), undefined);
  assert.ok(liveActivityMessage({ ...waiting, expiresAt: now + MAX_INTERACTION_TTL_MS }, now));
});
