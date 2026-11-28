export type PushEnvironment = "sandbox" | "production";
export type PushLocale = "zh" | "en";

export interface PushDevice {
  deviceId: string;
  token: string;
  environment: PushEnvironment;
}

export interface PushBinding extends PushDevice {
  hostKey: string;
}

export interface PushLease extends PushBinding {
  expiresAt: number;
}

export type PushEvent = { sessionId: string; locale: PushLocale } & (
  | { kind: "approval" | "question"; interactionId: string; expiresAt: number }
  | { kind: "run_done" | "run_error" }
);

export interface PushProof {
  credential: string;
  event: PushEvent;
  timestamp: number;
  nonce: string;
  signature: string;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isOpaqueKey(value: unknown, bytes = 18): value is string {
  return typeof value === "string" && value.length === Math.ceil(bytes * 4 / 3) && /^[A-Za-z0-9_-]+$/.test(value)
    && Buffer.from(value, "base64url").toString("base64url") === value;
}

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
}

export function isApnsToken(value: unknown): value is string {
  return typeof value === "string" && /^(?:[a-f0-9]{2}){16,128}$/.test(value);
}

function readDevice(value: Record<string, unknown>): PushDevice | undefined {
  const { deviceId, token, environment } = value;
  if (!isUuid(deviceId) || !isApnsToken(token) || (environment !== "sandbox" && environment !== "production")) return;
  return { deviceId, token, environment };
}

export function parsePushDevice(value: unknown): PushDevice | undefined {
  if (isRecord(value) && Object.keys(value).length === 3) return readDevice(value);
}

function readBinding(value: Record<string, unknown>): PushBinding | undefined {
  const device = readDevice(value);
  const { hostKey } = value;
  if (device && isOpaqueKey(hostKey, 44)) return { ...device, hostKey };
}

export function parsePushBinding(value: unknown): PushBinding | undefined {
  if (isRecord(value) && Object.keys(value).length === 4) return readBinding(value);
}

function isTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function parsePushLease(value: unknown): PushLease | undefined {
  if (!isRecord(value) || Object.keys(value).length !== 5 || !isTimestamp(value.expiresAt)) return;
  const binding = readBinding(value);
  if (binding) return { ...binding, expiresAt: value.expiresAt };
}

export function isCredential(value: unknown): value is string {
  return typeof value === "string" && value.length <= 768 && /^[\w-]+\.[\w-]{43}$/.test(value);
}

// Parses only public claims. The gateway verifies the MAC before ever using them.
export function parseRegistrationCredential(value: unknown): PushLease | undefined {
  if (!isCredential(value)) return;
  try {
    return parsePushLease(JSON.parse(Buffer.from(value.slice(0, value.indexOf(".")), "base64url").toString("utf8")));
  } catch {
    return;
  }
}

export function parsePushEvent(value: unknown): PushEvent | undefined {
  if (!isRecord(value)) return;
  const { kind, sessionId, locale = "zh", interactionId, expiresAt } = value;
  if (!isUuid(sessionId) || (locale !== "zh" && locale !== "en")) return;
  const count = Object.keys(value).length - (Object.hasOwn(value, "locale") ? 1 : 0);
  if ((kind === "approval" || kind === "question") && count === 4 && isOpaqueKey(interactionId) && isTimestamp(expiresAt)) {
    return { kind, sessionId, interactionId, expiresAt, locale };
  }
  if ((kind === "run_done" || kind === "run_error") && count === 2) return { kind, sessionId, locale };
}

export function parsePushProof(value: unknown): PushProof | undefined {
  if (!isRecord(value) || Object.keys(value).length !== 5) return;
  const { credential, timestamp, nonce, signature } = value;
  const event = parsePushEvent(value.event);
  if (event && isCredential(credential) && isTimestamp(timestamp) && isOpaqueKey(nonce) && isOpaqueKey(signature, 64)) {
    return { credential, event, timestamp, nonce, signature };
  }
}

export function pushSigningInput({ credential, timestamp, nonce, event }: Omit<PushProof, "signature">): string {
  return JSON.stringify([
    "claude-remote/push/v1", credential, timestamp, nonce, event.kind, event.sessionId, event.locale,
    "interactionId" in event ? event.interactionId : null, "expiresAt" in event ? event.expiresAt : null,
  ]);
}

export function pushUrl(event: PushEvent): string {
  return "interactionId" in event
    ? `claude-remote://approval/${event.interactionId}?session=${event.sessionId}`
    : `claude-remote://session/${event.sessionId}`;
}
