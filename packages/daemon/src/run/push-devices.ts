import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { link, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import {
  isRecord, liveActivitySigningInput, parsePushDevice, parseRegistrationCredential, pushSigningInput,
  type LiveActivityPushEvent, type LiveActivityPushProof, type PushDevice, type PushEvent, type PushProof,
} from "@claude-remote/push-gateway/protocol";

const MAX_DEVICES = 32;
const RENEWAL_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_LEASE_MS = 91 * 24 * 60 * 60 * 1000;

interface Registration extends PushDevice {
  credential: string;
  expiresAt: number;
}

export class PushDevices {
  readonly hostKey: string;
  readonly #privateKey: KeyObject;
  readonly #file: string;
  #devices: Registration[];
  #writes = Promise.resolve();

  private constructor(file: string, privateKey: KeyObject, devices: Registration[]) {
    if (privateKey.asymmetricKeyType !== "ed25519") throw new Error("invalid push host key");
    this.hostKey = createPublicKey(privateKey).export({ type: "spki", format: "der" }).toString("base64url");
    this.#file = file;
    this.#privateKey = privateKey;
    this.#devices = devices;
  }

  static async open(file: string): Promise<PushDevices> {
    let raw: string;
    try {
      raw = await readFile(file, "utf8");
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
      const registry = new PushDevices(file, generateKeyPairSync("ed25519").privateKey, []);
      try {
        await registry.#save([], true);
        return registry;
      } catch (createError) {
        if (!(createError instanceof Error) || !("code" in createError) || createError.code !== "EEXIST") throw createError;
        raw = await readFile(file, "utf8");
      }
    }
    const state: unknown = JSON.parse(raw);
    if (!isRecord(state) || typeof state.key !== "string" || !Array.isArray(state.devices) || state.devices.length > MAX_DEVICES) {
      throw new Error("invalid push registry");
    }
    const key = createPrivateKey({ key: Buffer.from(state.key, "base64url"), type: "pkcs8", format: "der" });
    const registry = new PushDevices(file, key, []);
    for (const entry of state.devices as unknown[]) {
      if (!isRecord(entry) || typeof entry.credential !== "string") throw new Error("invalid push registration");
      const lease = parseRegistrationCredential(entry.credential);
      if (!lease || lease.hostKey !== registry.hostKey) throw new Error("invalid push registration binding");
      const { deviceId, token, environment, expiresAt } = lease;
      registry.#devices.push({ deviceId, token, environment, expiresAt, credential: entry.credential });
    }
    return registry;
  }

  matches(device: PushDevice, now = Date.now()): boolean {
    return this.#devices.some((entry) => entry.deviceId === device.deviceId && entry.token === device.token
      && entry.environment === device.environment && entry.expiresAt - now > RENEWAL_WINDOW_MS);
  }

  list(now = Date.now()): readonly Registration[] {
    return this.#devices.filter((device) => device.expiresAt > now);
  }

  upsert(device: PushDevice, credential: string): Promise<"ok" | "invalid" | "full"> {
    return this.#serialize(async () => {
      const lease = parseRegistrationCredential(credential);
      const now = Date.now();
      if (!lease || lease.hostKey !== this.hostKey || lease.deviceId !== device.deviceId || lease.token !== device.token
        || lease.environment !== device.environment || lease.expiresAt <= now || lease.expiresAt - now > MAX_LEASE_MS) return "invalid";
      const current = this.#devices.find((entry) => entry.deviceId === device.deviceId);
      if (current?.credential === credential) return "ok";
      if (current && current.expiresAt > lease.expiresAt) return "invalid";
      const next = this.list(now).filter((entry) => entry.deviceId !== device.deviceId
        && !(entry.token === device.token && entry.environment === device.environment));
      if (next.length >= MAX_DEVICES) return "full";
      await this.#save([...next, { ...device, expiresAt: lease.expiresAt, credential }]);
      return "ok";
    });
  }

  remove(deviceId: string): Promise<void> {
    return this.#serialize(() => this.#remove((device) => device.deviceId === deviceId));
  }

  removeInvalid(snapshot: Registration): Promise<void> {
    return this.#serialize(() => this.#remove((device) => device === snapshot));
  }

  proof(device: Registration, event: PushEvent, timestamp: number): PushProof {
    const unsigned = { credential: device.credential, event, timestamp, nonce: randomBytes(18).toString("base64url") };
    const signature = sign(null, Buffer.from(pushSigningInput(unsigned)), this.#privateKey).toString("base64url");
    return { ...unsigned, signature };
  }

  liveActivityProof(device: Registration, activityToken: string, event: LiveActivityPushEvent, timestamp: number): LiveActivityPushProof {
    const unsigned = { credential: device.credential, activityToken, event, timestamp, nonce: randomBytes(18).toString("base64url") };
    const signature = sign(null, Buffer.from(liveActivitySigningInput(unsigned)), this.#privateKey).toString("base64url");
    return { ...unsigned, signature };
  }

  async #remove(predicate: (device: Registration) => boolean): Promise<void> {
    const next = this.#devices.filter((device) => !predicate(device));
    if (next.length !== this.#devices.length) await this.#save(next);
  }

  #serialize<T>(update: () => Promise<T>): Promise<T> {
    const result = this.#writes.then(update);
    this.#writes = result.then(() => undefined, () => undefined);
    return result;
  }

  async #save(devices: Registration[], create = false): Promise<void> {
    const temp = `${this.#file}.${randomBytes(12).toString("hex")}.tmp`;
    const key = this.#privateKey.export({ type: "pkcs8", format: "der" }).toString("base64url");
    await mkdir(dirname(this.#file), { recursive: true, mode: 0o700 });
    const file = await open(temp, "wx", 0o600);
    try {
      try {
        await file.writeFile(JSON.stringify({ key, devices: devices.map(({ credential }) => ({ credential })) }));
      } finally {
        await file.close();
      }
      if (create) await link(temp, this.#file);
      else await rename(temp, this.#file);
      this.#devices = devices;
    } finally {
      await unlink(temp).catch(() => undefined);
    }
  }
}

export function parseDeviceRegistration(value: unknown): { device: PushDevice; credential?: string } | undefined {
  if (!isRecord(value)) return;
  const { credential, ...fields } = value;
  const device = parsePushDevice(fields);
  if (!device) return;
  if (!Object.hasOwn(value, "credential")) return { device };
  if (typeof credential === "string") return { device, credential };
}
