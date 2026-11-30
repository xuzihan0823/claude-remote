import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  type CipherGCM,
  type DecipherGCM,
} from "node:crypto";

import {
  E2EE_PROTOCOL,
  KEY_LENGTH,
  NONCE_LENGTH,
  SESSION_ID_LENGTH,
  encodeE2eeHeader,
  encodeE2eeNonce,
  encodeE2eeTranscript,
  type E2eeHello,
  type E2eeReady,
} from "@claude-remote/relay/e2ee";

const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");
const X25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");

/** 客户端（模拟 iOS）端会话：与 E2eeServerSession 对偶，用于验证往返。 */
interface ClientSchedule {
  mobileToDesktopKey: Uint8Array;
  desktopToMobileKey: Uint8Array;
  sessionId: Uint8Array;
}

class ClientSession {
  readonly #schedule: ClientSchedule;
  #inboundCounter = 0n;
  #outboundCounter = 0n;

  private constructor(schedule: ClientSchedule) {
    this.#schedule = schedule;
  }

  static fromHelloAndReady(hello: E2eeHello, ready: E2eeReady, clientKeyPair: { privateKeyRaw: Buffer; publicKeyRaw: Buffer }): ClientSession | null {
    const desktopPublicKeyB64 = ready.desktopPublicKeyB64;
    const clientNonceB64 = hello.clientNonceB64;
    const desktopNonceB64 = ready.desktopNonceB64;
    if (!desktopPublicKeyB64 || !clientNonceB64 || !desktopNonceB64) return null;
    const clientNonce = Buffer.from(clientNonceB64, "base64");
    const desktopNonce = Buffer.from(desktopNonceB64, "base64");
    const desktopPublicKeyRaw = Buffer.from(desktopPublicKeyB64, "base64");
    if (clientNonce.length !== KEY_LENGTH || desktopNonce.length !== KEY_LENGTH || desktopPublicKeyRaw.length !== KEY_LENGTH) return null;

    const clientPriv = createPrivateKey({ key: Buffer.concat([X25519_PKCS8_PREFIX, clientKeyPair.privateKeyRaw]), format: "der", type: "pkcs8" });
    const desktopPub = createPublicKey({ key: Buffer.concat([X25519_SPKI_PREFIX, desktopPublicKeyRaw]), format: "der", type: "spki" });
    const sharedSecret = diffieHellman({ privateKey: clientPriv, publicKey: desktopPub });

    // 复刻 transcript（与协议侧 encodeE2eeTranscript 一致）
    const handshake = {
      hello,
      ready,
      clientPublicKey: clientKeyPair.publicKeyRaw,
      desktopPublicKey: desktopPublicKeyRaw,
      clientNonce,
      desktopNonce,
    };
    const transcript = encodeE2eeTranscript(handshake);
    const saltInput = Buffer.concat([
      Buffer.from("claude-remote-e2ee/v1/salt", "utf8"),
      Buffer.from([0]),
      clientNonce,
      desktopNonce,
    ]);
    const salt = createHash("sha256").update(saltInput).digest();
    const transcriptHash = createHash("sha256").update(transcript).digest();
    const info = Buffer.concat([Buffer.from("claude-remote-e2ee/v1/session", "utf8"), Buffer.from([0]), transcriptHash]);
    const expanded = Buffer.from(hkdfSync("sha256", sharedSecret, salt, info, 96));
    return new ClientSession({
      mobileToDesktopKey: expanded.subarray(0, KEY_LENGTH),
      desktopToMobileKey: expanded.subarray(KEY_LENGTH, KEY_LENGTH * 2),
      sessionId: expanded.subarray(KEY_LENGTH * 2, KEY_LENGTH * 2 + SESSION_ID_LENGTH),
    });
  }

  sealFrame(plaintext: Uint8Array, payloadKind: "text" | "binary"): Uint8Array {
    const counter = this.#outboundCounter;
    const nonce = encodeE2eeNonce({ direction: "mobile-to-desktop", payloadKind, counter });
    const header = encodeE2eeHeader({ sessionId: this.#schedule.sessionId, direction: "mobile-to-desktop", payloadKind, counter });
    const cipher = createCipheriv("chacha20-poly1305", this.#schedule.mobileToDesktopKey, nonce, { authTagLength: 16 }) as CipherGCM;
    cipher.setAAD(Buffer.from(header));
    const ct = Buffer.concat([cipher.update(Buffer.from(plaintext)), cipher.final()]);
    const tag = cipher.getAuthTag();
    this.#outboundCounter++;
    return Buffer.concat([nonce, tag, ct]);
  }

  openFrame(frame: Uint8Array, payloadKind: "text" | "binary"): Uint8Array | null {
    if (frame.length < NONCE_LENGTH + 16) return null;
    const expectedCounter = this.#inboundCounter;
    const nonce = encodeE2eeNonce({ direction: "desktop-to-mobile", payloadKind, counter: expectedCounter });
    if (!bufferEqual(frame.subarray(0, NONCE_LENGTH), nonce)) return null;
    const tag = Buffer.from(frame.subarray(NONCE_LENGTH, NONCE_LENGTH + 16));
    const ciphertext = Buffer.from(frame.subarray(NONCE_LENGTH + 16));
    const header = encodeE2eeHeader({ sessionId: this.#schedule.sessionId, direction: "desktop-to-mobile", payloadKind, counter: expectedCounter });
    try {
      const dec = createDecipheriv("chacha20-poly1305", this.#schedule.desktopToMobileKey, nonce, { authTagLength: 16 }) as DecipherGCM;
      dec.setAuthTag(tag);
      dec.setAAD(Buffer.from(header));
      const pt = Buffer.concat([dec.update(ciphertext), dec.final()]);
      this.#inboundCounter++;
      return pt;
    } catch {
      return null;
    }
  }
}

function bufferEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    diff |= x ^ y;
  }
  return diff === 0;
}

function makeClientKeyPair(): { privateKeyRaw: Buffer; publicKeyRaw: Buffer } {
  const { privateKey, publicKey } = generateKeyPairSync("x25519");
  const privDer = privateKey.export({ type: "pkcs8", format: "der" }) as Buffer;
  const pubDer = publicKey.export({ type: "spki", format: "der" }) as Buffer;
  return { privateKeyRaw: privDer.subarray(-KEY_LENGTH), publicKeyRaw: pubDer.subarray(-KEY_LENGTH) };
}

export function beginE2ee(transport: "direct" | "relay" = "direct", relayHostId?: string) {
  const keys = makeClientKeyPair();
  const hello: E2eeHello = {
    type: "cr_e2ee_hello",
    v: 1,
    clientPublicKeyB64: keys.publicKeyRaw.toString("base64"),
    clientNonceB64: randomBytes(KEY_LENGTH).toString("base64"),
    capabilities: { framing: [1], payloadKinds: ["text", "binary"] },
    context: { protocol: E2EE_PROTOCOL, initiator: "mobile", responder: "desktop", transport,
      ...(relayHostId === undefined ? {} : { relayHostId }) },
  };
  return { hello, complete: (ready: E2eeReady) => ClientSession.fromHelloAndReady(hello, ready, keys) };
}
