import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, randomUUID, verify } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:http2";
import type { IncomingHttpHeaders, ServerHttp2Session, ServerHttp2Stream } from "node:http2";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { APNS_CONCURRENCY, challengeMessage, createApnsClient, eventMessage, liveActivityMessage } from "../src/apns.ts";
import type { ApnsConfig } from "../src/apns.ts";
import { loadConfig } from "../src/config.ts";

const sandbox = { deviceId: randomUUID(), token: randomBytes(32).toString("hex"), environment: "sandbox" } as const;
const production = { ...sandbox, environment: "production" } as const;
const teamId = "EXAMPLE000";
const keyId = "EXAMPLE001";
const topic = "com.example.app";
const time = 1_800_000_000_543;
const challengeId = randomBytes(18).toString("base64url");
const nonce = randomBytes(18).toString("base64url");
const message = challengeMessage(challengeId, nonce);
const p256 = () => generateKeyPairSync("ec", { namedCurve: "prime256v1" });

async function fakeApns(t: TestContext, keys: ApnsConfig["keys"], timeoutMs = 2000) {
  const responses: ((stream: ServerHttp2Stream) => void)[] = [];
  const requests: { headers: IncomingHttpHeaders; payload: unknown }[] = [];
  const origins: string[] = [];
  const sessions = new Set<ServerHttp2Session>();
  const server = createServer();
  server.on("session", session => {
    sessions.add(session);
    session.on("error", () => {});
    session.once("close", () => sessions.delete(session));
  });
  server.on("stream", (stream, headers) => {
    const chunks: Buffer[] = [];
    stream.on("error", () => {});
    stream.on("data", (chunk: Buffer) => chunks.push(chunk));
    stream.once("end", () => {
      const payload: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      requests.push({ headers, payload });
      const respond = responses.shift();
      if (respond) respond(stream);
      else {
        stream.respond({ ":status": 200 });
        stream.end();
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  const clock = { time };
  const client = createApnsClient({ topic, keys }, {
    timeoutMs, now: () => clock.time, connect: origin => {
      origins.push(origin);
      return connect(`http://127.0.0.1:${address.port}`);
    },
  });
  t.after(() => {
    client.close();
    for (const session of sessions) session.destroy();
    return new Promise<void>(resolve => server.close(() => resolve()));
  });
  return { ...client, requests, origins, clock, responses };
}

function verifyJwt(bearer: string | undefined, publicKey: KeyObject, kid: string, issuedAt: number): void {
  assert(bearer && bearer.startsWith("bearer "));
  const [header, claims, signature] = bearer.slice(7).split(".");
  assert(header && claims && signature);
  assert.deepEqual(JSON.parse(Buffer.from(header, "base64url").toString()), { alg: "ES256", kid });
  assert.deepEqual(JSON.parse(Buffer.from(claims, "base64url").toString()), { iss: teamId, iat: Math.floor(issuedAt / 1000) });
  const bytes = Buffer.from(signature, "base64url");
  assert.equal(bytes.length, 64);
  assert(verify("sha256", Buffer.from(`${header}.${claims}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, bytes));
}

test("APNs sends a 160-byte Live Activity token to the topic derived from the configured bundle", async t => {
  const { privateKey } = p256();
  const apns = await fakeApns(t, { sandbox: { teamId, keyId, privateKey } });
  const token = "ab".repeat(160);
  const update = liveActivityMessage({ event: "update", state: "running", sessionId: randomUUID(),
    startedAt: time, staleAt: time + 90_000, locale: "en" }, time);
  assert(update);
  assert.deepEqual(await apns.send({ ...sandbox, token }, update), { status: 200 });
  assert.deepEqual(await apns.send(sandbox, message), { status: 200 });
  assert.equal(apns.requests[0]?.headers[":path"], `/3/device/${token}`);
  assert.equal(apns.requests[0]?.headers["apns-topic"], `${topic}.push-type.liveactivity`);
  assert.equal(apns.requests[0]?.headers["apns-push-type"], "liveactivity");
  assert.equal(apns.requests[0]?.headers["apns-priority"], "5");
  assert.equal(apns.requests[0]?.headers["apns-expiration"], String(update.expiration));
  assert.deepEqual(apns.requests[0]?.payload, update.payload);
  assert.equal(apns.requests[1]?.headers["apns-topic"], topic);
});

test("APNs transport uses fixed origins and one cached ES256 token per key across reused connections", async t => {
  const { privateKey, publicKey } = p256();
  const key = { teamId, keyId, privateKey };
  const apns = await fakeApns(t, { sandbox: key, production: key });
  const first = await apns.send(sandbox, message);
  assert.deepEqual(first, { status: 200 });
  const sessionId = randomUUID();
  const alert = eventMessage({ kind: "run_done", sessionId, locale: "en" }, time);
  assert(alert);
  apns.clock.time += 48 * 60_000 - 1000;
  assert.deepEqual(await apns.send(sandbox, alert), { status: 200 });
  assert.deepEqual(await apns.send(production, alert), { status: 200 });
  const [challenge, second, third] = apns.requests;
  assert(challenge && second && third);
  assert.deepEqual(apns.origins, ["https://api.sandbox.push.apple.com", "https://api.push.apple.com"]);
  const bearer = challenge.headers.authorization;
  verifyJwt(bearer, publicKey, keyId, time);
  assert.equal(second.headers.authorization, bearer);
  assert.equal(third.headers.authorization, bearer);
  assert.equal(challenge.headers[":method"], "POST");
  assert.equal(challenge.headers[":path"], `/3/device/${sandbox.token}`);
  assert.equal(challenge.headers["apns-topic"], topic);
  assert.equal(challenge.headers["apns-push-type"], "background");
  assert.equal(challenge.headers["apns-priority"], "5");
  assert.equal(challenge.headers["apns-expiration"], "0");
  assert.equal(challenge.headers["apns-collapse-id"], undefined);
  assert.deepEqual(challenge.payload, message.payload);
  assert.equal(second.headers["apns-push-type"], "alert");
  assert.equal(second.headers["apns-priority"], "10");
  assert.equal(second.headers["apns-expiration"], String(Math.floor((time + 3_600_000) / 1000)));
  assert.equal(second.headers["apns-collapse-id"], sessionId);
  apns.clock.time += 1000;
  assert.deepEqual(await apns.send(sandbox, message), { status: 200 });
  const refreshed = apns.requests[3]?.headers.authorization;
  assert.notEqual(refreshed, bearer);
  verifyJwt(refreshed, publicKey, keyId, apns.clock.time);
  assert.equal(apns.origins.length, 2);
});

test("APNs scopes key configuration to the environment and handles upstream responses and GOAWAY without replay", async t => {
  const dev = p256();
  const prod = p256();
  const prodKeyId = "EXAMPLE002";
  const apns = await fakeApns(t, {
    sandbox: { teamId, keyId, privateKey: dev.privateKey },
    production: { teamId, keyId: prodKeyId, privateKey: prod.privateKey },
  });
  apns.responses.push(stream => {
    stream.respond({ ":status": 410 });
    stream.end(JSON.stringify({ reason: "Unregistered", timestamp: time }));
  });
  assert.deepEqual(await apns.send(sandbox, message), { status: 410, reason: "Unregistered" });
  apns.responses.push(stream => {
    stream.respond({ ":status": 400 });
    stream.end("not JSON");
  });
  assert.deepEqual(await apns.send(production, message), { status: 400 });
  verifyJwt(apns.requests[0]?.headers.authorization, dev.publicKey, keyId, time);
  verifyJwt(apns.requests[1]?.headers.authorization, prod.publicKey, prodKeyId, time);
  apns.responses.push(stream => stream.session?.goaway(0, 1));
  assert.deepEqual(await apns.send(sandbox, message), { status: 0 });
  assert.equal(apns.requests.length, 3);
  assert.deepEqual(await apns.send(sandbox, message), { status: 200 });
  assert.deepEqual(apns.origins, ["https://api.sandbox.push.apple.com", "https://api.push.apple.com", "https://api.sandbox.push.apple.com"]);
});

test("APNs bounds bytes, time and concurrent requests, and closes cleanly", async t => {
  const { privateKey } = p256();
  const key = { teamId, keyId, privateKey };
  const apns = await fakeApns(t, { sandbox: key, production: key }, 350);
  assert.deepEqual(await apns.send(sandbox, { ...message, payload: { overflow: "x".repeat(4096) } }), { status: 0 });
  assert.deepEqual(apns.origins, []);
  apns.responses.push(stream => {
    stream.respond({ ":status": 200 });
    stream.end("x".repeat(4097));
  });
  assert.deepEqual(await apns.send(sandbox, message), { status: 0 });
  apns.responses.push(() => {});
  const start = performance.now();
  assert.deepEqual(await apns.send(sandbox, message), { status: 0 });
  assert(performance.now() - start < 1500);
  const before = apns.requests.length;
  apns.responses.push(() => {});
  const pending = Array.from({ length: APNS_CONCURRENCY }, () => apns.send(production, message));
  assert.deepEqual(await apns.send(production, message), { status: 0 });
  assert((await Promise.all(pending)).every(result => result.status === 0));
  assert.equal(apns.requests.length, before + 1);
  assert.deepEqual(await apns.send(production, message), { status: 200 });
  apns.close();
  assert.deepEqual(await apns.send(sandbox, message), { status: 0 });
});

test("configuration supports a legacy base key, separate scoped keys, and fails closed on malformed config", t => {
  const directory = mkdtempSync(join(tmpdir(), "push-gateway-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "example.p8");
  const notP256 = join(directory, "invalid.p8");
  writeFileSync(path, p256().privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  writeFileSync(notP256, generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  const env = { PUSH_CREDENTIAL_SECRET: randomBytes(32).toString("base64url"), APNS_TEAM_ID: teamId, APNS_TOPIC: topic };
  const shared = { APNS_KEY_ID: keyId, APNS_KEY_PATH: path };
  const scoped = { APNS_KEY_ID_SANDBOX: "EXAMPLE002", APNS_KEY_PATH_SANDBOX: path };
  const base = loadConfig({ ...env, ...shared });
  assert.equal(base.apns.keys.sandbox, base.apns.keys.production);
  assert.equal(base.trustProxy, false);
  assert.equal(base.port, 8791);
  const mixed = loadConfig({ ...env, ...shared, ...scoped });
  assert.equal(mixed.apns.keys.sandbox?.keyId, "EXAMPLE002");
  assert.equal(mixed.apns.keys.production?.keyId, keyId);
  const sandboxOnly = loadConfig({ ...env, ...scoped });
  assert.equal(sandboxOnly.apns.keys.sandbox?.keyId, "EXAMPLE002");
  assert.equal(sandboxOnly.apns.keys.production, undefined);
  const distinct = loadConfig({ ...env, ...scoped, APNS_KEY_ID_PRODUCTION: keyId, APNS_KEY_PATH_PRODUCTION: path, PUSH_TRUST_PROXY: "1" });
  assert.equal(distinct.trustProxy, true);
  assert.notEqual(distinct.apns.keys.sandbox, distinct.apns.keys.production);
  assert.throws(() => loadConfig(env), /required for at least one environment/);
  assert.throws(() => loadConfig({ ...env, ...shared, APNS_KEY_PATH_SANDBOX: path }), /Invalid APNS_KEY_ID_SANDBOX/);
  assert.throws(() => loadConfig({ ...env, ...shared, APNS_KEY_PATH: notP256 }), { message: "Invalid APNS_KEY_PATH" });
  assert.throws(() => loadConfig({ ...env, ...shared, PUSH_CREDENTIAL_SECRET: "A".repeat(42) + "B" }), /Invalid PUSH_CREDENTIAL_SECRET/);
  assert.throws(() => loadConfig({ ...env, ...shared, PUSH_TRUST_PROXY: "true" }), /Invalid PUSH_TRUST_PROXY/);
});

test("inline .p8 uses canonical standard base64 and is mutually exclusive with a key file", () => {
  const pem = p256().privateKey.export({ type: "pkcs8", format: "pem" });
  const inline = Buffer.from(pem).toString("base64");
  const env = { PUSH_CREDENTIAL_SECRET: randomBytes(32).toString("base64url"), APNS_TEAM_ID: teamId, APNS_TOPIC: topic };
  const legacy = loadConfig({ ...env, APNS_KEY_ID: keyId, APNS_PRIVATE_KEY_B64: inline });
  assert.equal(legacy.apns.keys.sandbox, legacy.apns.keys.production);
  assert.equal(legacy.apns.keys.sandbox?.privateKey.export({ type: "pkcs8", format: "pem" }), pem);
  const prod = { ...env, APNS_KEY_ID_PRODUCTION: keyId, APNS_PRIVATE_KEY_B64_PRODUCTION: inline };
  const productionOnly = loadConfig(prod);
  assert.equal(productionOnly.apns.keys.sandbox, undefined);
  assert.equal(productionOnly.apns.keys.production?.keyId, keyId);
  const sandboxOnly = loadConfig({ ...env, APNS_KEY_ID_SANDBOX: keyId, APNS_PRIVATE_KEY_B64_SANDBOX: inline });
  assert.equal(sandboxOnly.apns.keys.sandbox?.keyId, keyId);
  assert.equal(sandboxOnly.apns.keys.production, undefined);
  assert.throws(() => loadConfig({ ...prod, APNS_KEY_PATH_PRODUCTION: "/example/production.p8" }),
    /exactly one of APNS_KEY_PATH_PRODUCTION or APNS_PRIVATE_KEY_B64_PRODUCTION/);
  assert.throws(() => loadConfig({ ...env, APNS_KEY_ID_PRODUCTION: keyId }),
    /exactly one of APNS_KEY_PATH_PRODUCTION or APNS_PRIVATE_KEY_B64_PRODUCTION/);
  assert.throws(() => loadConfig({ ...prod, APNS_PRIVATE_KEY_B64_PRODUCTION: ` ${inline}` }),
    { message: "Invalid APNS_PRIVATE_KEY_B64_PRODUCTION" });
});
