import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isIP } from "node:net";
import { APNS_CONCURRENCY, challengeMessage, eventMessage, liveActivityMessage } from "./apns.ts";
import type { ApnsMessage, ApnsResult, ApnsSend } from "./apns.ts";
import { importHostKey, issueCredential, verifyCredential, verifyLiveActivityProof, verifyProof } from "./auth.ts";
import { ExpiringStore, RateLimiter } from "./limits.ts";
import { CLOCK_SKEW_MS, isOpaqueKey, isRecord, parseLiveActivityPushProof, parsePushBinding, parsePushProof } from "./protocol.ts";
import type { PushBinding, PushDevice } from "./protocol.ts";

const CHALLENGE_TTL_MS = 90_000;
const MAX_BODY_BYTES = 4096;

const defaults = {
  preauthGlobal: 240, preauthSource: 40, challengesPerDevice: 4, redemptionsPerDevice: 8,
  pushIntakeGlobal: 900, pushIntakeSource: 180, pushGlobal: 480, pushPerHost: 60, pushPerDevice: 40,
  challengeCapacity: 512, replayCapacity: 2048, rateCapacity: 4096,
  requestConcurrency: 48, apnsConcurrency: APNS_CONCURRENCY,
};

interface Challenge {
  binding: PushBinding;
  nonce: Buffer;
  delivered: boolean;
}

interface Reply {
  status: number;
  body: object;
}

const error = (status: number, code: string): Reply => ({ status, body: { error: code } });
const invalidRequest = error(400, "invalid_request");
const unauthorized = error(401, "unauthorized");
const unavailable = error(503, "push_unavailable");
const limited = error(429, "rate_limited");
const success = (body: object): Reply => ({ status: 200, body });

export function createGateway(options: {
  credentialSecret: Buffer;
  send: ApnsSend;
  trustProxy?: boolean;
  now?: () => number;
  limits?: Partial<typeof defaults>;
  report?: (counts: Readonly<Record<string, number>>) => void;
}) {
  if (options.credentialSecret.length < 32) throw new Error("Invalid credential secret");
  const wallClock = options.now ?? Date.now;
  let lastTime = wallClock();
  const now = () => lastTime = Math.max(lastTime, wallClock());
  const limits = { ...defaults, ...options.limits };
  const challenges = new ExpiringStore<Challenge>(limits.challengeCapacity);
  const replays = new ExpiringStore<true>(limits.replayCapacity);
  const intakeRates = new RateLimiter(limits.rateCapacity);
  const registrationRates = new RateLimiter(limits.rateCapacity);
  const pushRates = new RateLimiter(limits.rateCapacity);
  const counts = new Map<number, number>();
  let active = 0;
  let sending = 0;

  const server = createServer({
    maxHeaderSize: 8192, headersTimeout: 5000, requestTimeout: 8000, connectionsCheckingInterval: 1000,
    keepAliveTimeout: 5000,
  }, (req, res) => {
    void handle(req, res);
  });
  server.maxConnections = 128;
  server.setTimeout(15_000);
  server.on("clientError", (_error, socket) => socket.destroy());
  server.on("checkContinue", (req, res) => respond(req, res, error(417, "invalid_request")));

  server.once("listening", () => {
    const sweep = setInterval(() => {
      const time = now();
      challenges.sweep(time);
      replays.sweep(time);
      intakeRates.sweep(time);
      registrationRates.sweep(time);
      pushRates.sweep(time);
    }, 1000).unref();
    const report = options.report;
    const log = report && setInterval(() => {
      if (!counts.size) return;
      report(Object.fromEntries(counts));
      counts.clear();
    }, 60_000).unref();
    server.once("close", () => {
      clearInterval(sweep);
      clearInterval(log);
    });
  });

  function respond(req: IncomingMessage, res: ServerResponse, { status, body }: Reply): void {
    if (options.report) counts.set(status, (counts.get(status) ?? 0) + 1);
    if (res.destroyed) return;
    if (!req.readableEnded) res.shouldKeepAlive = false;
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const route = req.url;
    const push = route === "/v1/push" || route === "/v1/live-activity";
    if (req.method !== "POST" || (!push && route !== "/v1/challenges" && route !== "/v1/credentials")) {
      return respond(req, res, error(404, "not_found"));
    }
    if (active >= limits.requestConcurrency) return respond(req, res, unavailable);
    const source = sourceAddress(req, options.trustProxy === true);
    if (!source) return respond(req, res, invalidRequest);
    const scope = push ? "push" : "register";
    if (!intakeRates.take(now(), [scope, push ? limits.pushIntakeGlobal : limits.preauthGlobal],
      [`${scope}:${source}`, push ? limits.pushIntakeSource : limits.preauthSource])) return respond(req, res, limited);

    active++;
    try {
      const body = await readJson(req);
      if (body.status !== 200) return respond(req, res, body.status === 413 ? error(413, "invalid_request") : invalidRequest);
      if (res.destroyed) return;
      const result = route === "/v1/challenges" ? await challenge(body.value)
        : route === "/v1/credentials" ? redeem(body.value) : await notify(body.value, route === "/v1/live-activity");
      respond(req, res, result);
    } catch {
      respond(req, res, unavailable);
    } finally {
      active--;
    }
  }

  async function dispatch({ deviceId, token, environment }: PushDevice, message: ApnsMessage): Promise<Reply> {
    sending++;
    let result: ApnsResult;
    try {
      result = await options.send({ deviceId, token, environment }, message);
    } catch {
      return error(502, "push_unavailable");
    } finally {
      sending--;
    }
    if (result.status === 200) return success({ ok: true });
    if ((result.status === 410 && result.reason === "Unregistered")
        || (result.status === 400 && result.reason === "BadDeviceToken")) {
      const code = message.type === "liveactivity" ? "invalid_activity" : "invalid_device";
      return { status: 410, body: { error: code, apnsStatus: result.status, reason: result.reason } };
    }
    return error(502, "push_unavailable");
  }

  async function challenge(body: unknown): Promise<Reply> {
    const binding = parsePushBinding(body);
    if (!binding || !importHostKey(binding.hostKey)) return invalidRequest;
    const time = now();
    if (!registrationRates.take(time, ...deviceBuckets("challenge", binding, limits.challengesPerDevice))) return limited;
    if (sending >= limits.apnsConcurrency) return unavailable;
    const challengeId = randomBytes(18).toString("base64url");
    const nonce = randomBytes(18);
    const pending: Challenge = { binding, nonce, delivered: false };
    const expiresAt = time + CHALLENGE_TTL_MS;
    if (challenges.get(challengeId, time) || !challenges.set(challengeId, pending, expiresAt)) return unavailable;
    const result = await dispatch(binding, challengeMessage(challengeId, nonce.toString("base64url")));
    if (result.status !== 200 || expiresAt <= now()) {
      challenges.delete(challengeId);
      return result.status !== 200 ? result : unavailable;
    }
    pending.delivered = true;
    return success({ challengeId });
  }

  function redeem(body: unknown): Reply {
    if (!isRecord(body) || Object.keys(body).length !== 2 || !isOpaqueKey(body.challengeId) || !isOpaqueKey(body.nonce)) {
      return invalidRequest;
    }
    const time = now();
    const pending = challenges.get(body.challengeId, time)?.value;
    if (!pending?.delivered) return unauthorized;
    if (!registrationRates.take(time, ...deviceBuckets("redeem", pending.binding, limits.redemptionsPerDevice))) return limited;
    if (!timingSafeEqual(pending.nonce, Buffer.from(body.nonce, "base64url"))) return unauthorized;
    challenges.delete(body.challengeId);
    return success(issueCredential(options.credentialSecret, pending.binding, time));
  }

  async function notify(body: unknown, liveActivity: boolean): Promise<Reply> {
    const proof = liveActivity ? parseLiveActivityPushProof(body) : parsePushProof(body);
    if (!proof) return invalidRequest;
    const time = now();
    const lease = verifyCredential(options.credentialSecret, proof.credential, time);
    if (!lease) return error(401, "invalid_credential");
    if (Math.abs(time - proof.timestamp) > CLOCK_SKEW_MS) return unauthorized;
    const key = importHostKey(lease.hostKey);
    if (!key) return unauthorized;
    let target: PushDevice = lease;
    let message: ApnsMessage | undefined;
    if ("activityToken" in proof) {
      if (!verifyLiveActivityProof(key, proof)) return unauthorized;
      target = { deviceId: lease.deviceId, token: proof.activityToken, environment: lease.environment };
      message = liveActivityMessage(proof.event, time, proof.timestamp);
    } else {
      if (!verifyProof(key, proof)) return unauthorized;
      message = eventMessage(proof.event, time);
    }
    if (!message) return invalidRequest;
    const host = fingerprint(lease.hostKey);
    const replayKey = `${host}:${proof.nonce}`;
    if (replays.get(replayKey, time)) return unauthorized;
    if (sending >= limits.apnsConcurrency) return unavailable;
    if (!pushRates.take(time, ["global", limits.pushGlobal], [`host:${host}`, limits.pushPerHost],
      ...deviceBuckets("push", target, limits.pushPerDevice, liveActivity ? "activity" : "token"))) return limited;
    // Keep the nonce even when delivery fails: an ambiguous upstream result might already have sent the push.
    if (!replays.set(replayKey, true, proof.timestamp + CLOCK_SKEW_MS + 1)) return unavailable;
    return dispatch(target, message);
  }

  return server;
}

function fingerprint(value: string): string {
  return createHash("sha256").update(value).digest("base64url");
}

function deviceBuckets(scope: string, device: PushDevice, maximum: number, tokenScope = "token"): [string, number][] {
  return [[`${scope}:id:${fingerprint(device.deviceId.toLowerCase())}`, maximum],
    [`${scope}:${tokenScope}:${fingerprint(device.token)}`, maximum]];
}

function sourceAddress(req: IncomingMessage, trustProxy: boolean): string | undefined {
  const peer = req.socket.remoteAddress;
  if (!trustProxy || peer !== "127.0.0.1") return peer;
  const values = req.headersDistinct["x-push-client-ip"];
  const address = values?.length === 1 ? values[0] : undefined;
  if (!address || address.includes("%")) return;
  const family = isIP(address);
  if (family === 4) return address;
  if (family === 6) return new URL(`http://[${address}]/`).hostname;
}

async function readJson(req: IncomingMessage): Promise<{ status: 200; value: unknown } | { status: 400 | 413 }> {
  const type = req.headersDistinct["content-type"];
  if (type?.length !== 1 || !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(type[0] ?? "")) {
    return { status: 400 };
  }
  if (req.headers["content-encoding"] && req.headers["content-encoding"] !== "identity") return { status: 400 };
  if (Number(req.headers["content-length"]) > MAX_BODY_BYTES) return { status: 413 };
  try {
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      const bytes: Buffer = chunk;
      length += bytes.length;
      if (length > MAX_BODY_BYTES) return { status: 413 };
      chunks.push(bytes);
    }
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, length)));
    return { status: 200, value };
  } catch {
    return { status: 400 };
  }
}
