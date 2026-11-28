import { createPrivateKey } from "node:crypto";
import { readFileSync } from "node:fs";
import type { ApnsConfig, ApnsKey } from "./apns.ts";

export class ConfigError extends Error {}

function checked(value: string | undefined, pattern: RegExp, name: string): string {
  if (!value || !pattern.test(value)) throw new ConfigError(`Invalid ${name}`);
  return value;
}

export function loadConfig(env: NodeJS.ProcessEnv): { apns: ApnsConfig; credentialSecret: Buffer; port: number; trustProxy: boolean } {
  const encoded = checked(env.PUSH_CREDENTIAL_SECRET, /^[A-Za-z0-9_-]{43,683}$/, "PUSH_CREDENTIAL_SECRET");
  const credentialSecret = Buffer.from(encoded, "base64url");
  if (credentialSecret.length < 32 || credentialSecret.toString("base64url") !== encoded) {
    throw new ConfigError("Invalid PUSH_CREDENTIAL_SECRET");
  }
  const port = Number(checked(env.PUSH_PORT ?? "8791", /^\d{1,5}$/, "PUSH_PORT"));
  if (port < 1 || port > 65535) throw new ConfigError("Invalid PUSH_PORT");
  const trustProxy = checked(env.PUSH_TRUST_PROXY ?? "0", /^[01]$/, "PUSH_TRUST_PROXY") === "1";
  const teamId = checked(env.APNS_TEAM_ID, /^[A-Z0-9]{10}$/, "APNS_TEAM_ID");
  const topic = checked(env.APNS_TOPIC, /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/, "APNS_TOPIC");
  if (topic.length > 255) throw new ConfigError("Invalid APNS_TOPIC");

  function key(suffix: string): ApnsKey | undefined {
    const id = `APNS_KEY_ID${suffix}`;
    const path = `APNS_KEY_PATH${suffix}`;
    const base64 = `APNS_PRIVATE_KEY_B64${suffix}`;
    const file = env[path];
    const encodedKey = env[base64];
    if (env[id] === undefined && file === undefined && encodedKey === undefined) return;
    const keyId = checked(env[id], /^[A-Z0-9]{10}$/, id);
    if ((file === undefined) === (encodedKey === undefined)) {
      throw new ConfigError(`Set exactly one of ${path} or ${base64}`);
    }
    const source = file !== undefined ? path : base64;
    try {
      const pem = file !== undefined ? readFileSync(file) : decodePrivateKey(encodedKey);
      const privateKey = createPrivateKey(pem);
      if (privateKey.asymmetricKeyType === "ec" && privateKey.asymmetricKeyDetails?.namedCurve === "prime256v1") {
        return { teamId, keyId, privateKey };
      }
    } catch {
      // Do not log filesystem or key-parsing errors: these may expose operator configuration.
    }
    throw new ConfigError(`Invalid ${source}`);
  }

  const base = key("");
  const sandbox = key("_SANDBOX") ?? base;
  const production = key("_PRODUCTION") ?? base;
  if (!sandbox && !production) throw new ConfigError("APNs key required for at least one environment");
  const keys: ApnsConfig["keys"] = {};
  if (sandbox) keys.sandbox = sandbox;
  if (production) keys.production = production;
  return { apns: { topic, keys }, credentialSecret, port, trustProxy };
}

function decodePrivateKey(encoded: string | undefined): Buffer {
  if (!encoded || encoded.length > 4096) throw new ConfigError("Invalid APNs private key encoding");
  const pem = Buffer.from(encoded, "base64");
  if (pem.toString("base64") !== encoded) throw new ConfigError("Invalid APNs private key encoding");
  return pem;
}
