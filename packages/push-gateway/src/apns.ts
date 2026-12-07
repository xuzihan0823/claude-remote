import { sign } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { connect, constants } from "node:http2";
import type { ClientHttp2Session, OutgoingHttpHeaders } from "node:http2";
import { isRecord, pushUrl } from "./protocol.ts";
import type { LiveActivityPushEvent, PushDevice, PushEnvironment, PushEvent } from "./protocol.ts";

const APNS_ORIGINS: Record<PushEnvironment, string> = {
  sandbox: "https://api.sandbox.push.apple.com",
  production: "https://api.push.apple.com",
};
const MAX_APNS_BYTES = 4096;
const ROTATION_SECONDS = 48 * 60;
export const APNS_CONCURRENCY = 16;
export const MAX_INTERACTION_TTL_MS = 24 * 60 * 60 * 1000;

export interface ApnsKey {
  teamId: string;
  keyId: string;
  privateKey: KeyObject;
}

export interface ApnsConfig {
  topic: string;
  keys: Partial<Record<PushEnvironment, ApnsKey>>;
}

export interface ApnsMessage {
  type: "background" | "alert" | "liveactivity";
  priority: 5 | 10;
  expiration: number;
  collapseId?: string;
  payload: object;
}

export interface ApnsResult {
  status: number;
  reason?: string;
}

export type ApnsSend = (device: PushDevice, message: ApnsMessage) => Promise<ApnsResult>;

interface Connection {
  session: ClientHttp2Session;
  warmup?: Promise<ApnsResult>;
  used: boolean;
}

const NOT_AVAILABLE: ApnsResult = { status: 0 };

export function createApnsClient(config: ApnsConfig, options: {
  now?: () => number;
  connect?: (origin: string) => ClientHttp2Session;
  timeoutMs?: number;
} = {}): { send: ApnsSend; close: () => void } {
  const clock = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? 5000;
  const dial = options.connect ?? (origin => connect(origin, {
    minVersion: "TLSv1.2", rejectUnauthorized: true,
    peerMaxConcurrentStreams: 1, maxHeaderListPairs: 32, maxSessionMemory: 4,
  }));
  const sessions = new Map<PushEnvironment, Connection>();
  const tokens = new Map<ApnsKey, { issuedAt: number; value: string }>();
  let active = 0;
  let closed = false;

  function providerToken(key: ApnsKey): string {
    const now = Math.floor(clock() / 1000);
    const cached = tokens.get(key);
    if (cached && now < cached.issuedAt + ROTATION_SECONDS) return cached.value;
    const header = Buffer.from(JSON.stringify({ alg: "ES256", kid: key.keyId })).toString("base64url");
    const claims = Buffer.from(JSON.stringify({ iss: key.teamId, iat: now })).toString("base64url");
    const unsigned = `${header}.${claims}`;
    const signature = sign("sha256", Buffer.from(unsigned), { key: key.privateKey, dsaEncoding: "ieee-p1363" });
    const value = `${unsigned}.${signature.toString("base64url")}`;
    tokens.set(key, { issuedAt: now, value });
    return value;
  }

  function connection(environment: PushEnvironment): Connection {
    const existing = sessions.get(environment);
    if (existing && !existing.session.closed && !existing.session.destroyed) return existing;
    const session = dial(APNS_ORIGINS[environment]);
    const current: Connection = { session, used: false };
    sessions.set(environment, current);
    const handshake = setTimeout(() => session.destroy(), timeoutMs).unref();
    session.once("connect", () => clearTimeout(handshake));
    session.on("error", () => session.destroy());
    session.once("goaway", () => session.destroy());
    session.once("close", () => {
      clearTimeout(handshake);
      if (sessions.get(environment) === current) sessions.delete(environment);
    });
    session.setTimeout(10 * 60 * 1000, () => session.destroy());
    return current;
  }

  async function send(device: PushDevice, message: ApnsMessage): Promise<ApnsResult> {
    const key = config.keys[device.environment];
    if (!key || closed || active >= APNS_CONCURRENCY) return NOT_AVAILABLE;
    active++;
    const deadline = performance.now() + timeoutMs;
    try {
      const body = Buffer.from(JSON.stringify(message.payload));
      if (body.length > MAX_APNS_BYTES) return NOT_AVAILABLE;
      const current = connection(device.environment);
      if (current.warmup && (await current.warmup).status === 0) return NOT_AVAILABLE;
      if (closed || current.session.closed || current.session.destroyed) return NOT_AVAILABLE;
      const remaining = deadline - performance.now();
      if (remaining <= 0) return NOT_AVAILABLE;
      const headers: OutgoingHttpHeaders = {
        ":method": "POST",
        ":path": `/3/device/${device.token}`,
        authorization: `bearer ${providerToken(key)}`,
        "apns-topic": message.type === "liveactivity" ? `${config.topic}.push-type.liveactivity` : config.topic,
        "apns-push-type": message.type,
        "apns-priority": message.priority,
        "apns-expiration": message.expiration,
        "content-type": "application/json",
      };
      if (message.collapseId !== undefined) headers["apns-collapse-id"] = message.collapseId;
      const result = request(current.session, headers, body, remaining);
      // Apple only permits a single stream on a connection until the first authenticated request.
      if (!current.used) {
        current.used = true;
        current.warmup = result;
      }
      try {
        return await result;
      } finally {
        if (current.warmup === result) delete current.warmup;
      }
    } catch {
      return NOT_AVAILABLE;
    } finally {
      active--;
    }
  }

  function close(): void {
    closed = true;
    for (const { session } of sessions.values()) session.destroy();
    sessions.clear();
    tokens.clear();
  }

  return { send, close };
}

function request(session: ClientHttp2Session, headers: OutgoingHttpHeaders, body: Buffer, timeoutMs: number): Promise<ApnsResult> {
  const stream = session.request(headers);
  return new Promise(resolve => {
    let status = 0;
    let size = 0;
    const chunks: Buffer[] = [];
    const timer = setTimeout(cancel, timeoutMs).unref();
    function finish(result: ApnsResult): void {
      clearTimeout(timer);
      resolve(result);
    }
    function cancel(): void {
      finish(NOT_AVAILABLE);
      stream.close(constants.NGHTTP2_CANCEL);
    }
    stream.once("response", headers => { status = headers[":status"] ?? 0; });
    stream.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_APNS_BYTES) cancel();
      else chunks.push(chunk);
    });
    stream.once("end", () => {
      if (stream.rstCode !== constants.NGHTTP2_NO_ERROR || size > MAX_APNS_BYTES) return finish(NOT_AVAILABLE);
      if (status === 400 || status === 410) {
        try {
          const response: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (isRecord(response) && typeof response.reason === "string") {
            return finish({ status, reason: response.reason });
          }
        } catch {
          // An unreadable upstream error isn't evidence that a token is invalid.
        }
      }
      finish({ status });
    });
    stream.once("error", () => finish(NOT_AVAILABLE));
    stream.once("close", () => finish(NOT_AVAILABLE));
    stream.end(body);
  });
}

export function challengeMessage(challengeId: string, nonce: string): ApnsMessage {
  return {
    type: "background", priority: 5, expiration: 0,
    payload: { aps: { "content-available": 1 }, pushProof: { challengeId, nonce } },
  };
}

const BODY = {
  zh: {
    approval: "有一项操作需要你批准。",
    question: "有一个问题需要你回答。",
    run_done: "会话已完成。",
    run_error: "会话未能完成。",
  },
  en: {
    approval: "An action needs your approval.",
    question: "A question needs your answer.",
    run_done: "A session has finished.",
    run_error: "A session could not finish.",
  },
};

export function eventMessage(event: PushEvent, now: number): ApnsMessage | undefined {
  const interaction = "interactionId" in event;
  if (interaction && (event.expiresAt <= now || event.expiresAt > now + MAX_INTERACTION_TTL_MS)) return;
  return {
    type: "alert", priority: 10,
    expiration: Math.floor((interaction ? event.expiresAt : now + 60 * 60 * 1000) / 1000),
    collapseId: interaction ? event.interactionId : event.sessionId,
    payload: {
      aps: {
        alert: { title: "Claude Remote", body: BODY[event.locale][event.kind] },
        "thread-id": event.sessionId,
        "interruption-level": interaction ? "time-sensitive" : "active",
      },
      kind: event.kind,
      sessionId: event.sessionId,
      ...(interaction ? { interactionId: event.interactionId } : {}),
      url: pushUrl(event),
    },
  };
}

export function liveActivityMessage(event: LiveActivityPushEvent, now: number, timestampMs?: number): ApnsMessage | undefined {
  const waiting = "interactionId" in event;
  if (waiting && (event.expiresAt <= now || event.expiresAt > now + MAX_INTERACTION_TTL_MS)) return;
  const timestamp = Math.floor((timestampMs ?? now) / 1000);
  const staleAt = waiting ? event.expiresAt : event.event === "update" ? event.staleAt : 0;
  const contentState = {
    state: event.state, locale: event.locale, stage: "", title: "", toolName: "", thinking: "", response: "",
    detail: event.event === "end" ? event.detail : "",
    deepLink: waiting ? `claude-remote://approval/${event.interactionId}?session=${event.sessionId}`
      : `claude-remote://session/${event.sessionId}`,
    startedAt: event.startedAt, endedAt: event.event === "end" ? event.endedAt : 0,
    expiresAt: waiting ? event.expiresAt : 0, countdownFrom: waiting ? event.countdownFrom : 0,
    pendingCount: waiting ? event.pendingCount : 0, staleAt,
  };
  return {
    type: "liveactivity", priority: waiting ? 10 : 5,
    expiration: Math.floor((waiting ? event.expiresAt : now + 10 * 60_000) / 1000),
    payload: { aps: {
      timestamp, event: event.event, "content-state": contentState,
      ...(event.event === "end" ? { "dismissal-date": timestamp + event.dismissAfterSeconds }
        : { "stale-date": Math.floor(staleAt / 1000) }),
    } },
  };
}
