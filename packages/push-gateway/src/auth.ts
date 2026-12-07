import { createHmac, createPublicKey, timingSafeEqual, verify } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { isOpaqueKey, liveActivitySigningInput, parseRegistrationCredential, pushSigningInput } from "./protocol.ts";
import type { LiveActivityPushProof, PushBinding, PushLease, PushProof } from "./protocol.ts";

const LEASE_MS = 90 * 24 * 60 * 60 * 1000;

export function importHostKey(value: string): KeyObject | undefined {
  try {
    const der = Buffer.from(value, "base64url");
    const key = createPublicKey({ key: der, format: "der", type: "spki" });
    if (key.asymmetricKeyType === "ed25519" && key.export({ format: "der", type: "spki" }).equals(der)) return key;
  } catch {
    return;
  }
}

function mac(secret: Buffer, claims: string): Buffer {
  return createHmac("sha256", secret).update(claims, "ascii").digest();
}

export function issueCredential(secret: Buffer, binding: PushBinding, now: number): { credential: string; expiresAt: number } {
  const expiresAt = now + LEASE_MS;
  const lease: PushLease = { ...binding, expiresAt };
  const claims = Buffer.from(JSON.stringify(lease)).toString("base64url");
  return { credential: `${claims}.${mac(secret, claims).toString("base64url")}`, expiresAt };
}

export function verifyCredential(secret: Buffer, credential: string, now: number): PushLease | undefined {
  const dot = credential.indexOf(".");
  const claims = credential.slice(0, dot);
  const tag = credential.slice(dot + 1);
  if (!isOpaqueKey(tag, 32) || !timingSafeEqual(mac(secret, claims), Buffer.from(tag, "base64url"))) return;
  const lease = parseRegistrationCredential(credential);
  if (lease && lease.expiresAt > now) return lease;
}

export function verifyProof(key: KeyObject, proof: PushProof): boolean {
  return verify(null, Buffer.from(pushSigningInput(proof)), key, Buffer.from(proof.signature, "base64url"));
}

export function verifyLiveActivityProof(key: KeyObject, proof: LiveActivityPushProof): boolean {
  return verify(null, Buffer.from(liveActivitySigningInput(proof)), key, Buffer.from(proof.signature, "base64url"));
}
