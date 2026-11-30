import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

import { E2EE_PROTOCOL, KEY_LENGTH, NONCE_LENGTH, parseE2eeHello } from "@claude-remote/relay/e2ee";
import { createE2eeClientHandshake, E2eeServerSession, generateE2eeKeyPair } from "../src/e2ee-session.js";
import { beginE2ee } from "./fixtures/e2ee-client.js";

test("E2EE 握手往返：客户端 seal → 服务端 open；服务端 seal → 客户端 open", () => {
  const serverKeys = generateE2eeKeyPair();
  const handshake = beginE2ee("relay", "relay.example.com");
  const accepted = E2eeServerSession.acceptHello(handshake.hello, {
    privateKeyB64: serverKeys.privateKeyB64, transport: "relay", relayHostId: "relay.example.com",
  });
  assert.ok(accepted);
  const { ready, session } = accepted;
  assert.equal(ready.desktopPublicKeyB64, serverKeys.publicKeyB64);
  const client = handshake.complete(ready);
  assert.ok(client);

  const sealedText = client.sealFrame(Buffer.from("hello over E2EE", "utf8"), "text");
  const openedText = session.openFrame(sealedText, "text");
  assert.ok(openedText);
  assert.equal(Buffer.from(openedText).toString("utf8"), "hello over E2EE");

  const binPayload = randomBytes(1000);
  const sealedBin = session.sealFrame(binPayload, "binary");
  const openedBin = client.openFrame(sealedBin, "binary");
  assert.ok(openedBin);
  assert.deepEqual(Buffer.from(openedBin), binPayload);
});

test("E2EE 拒绝认证失败与已消费的 counter", () => {
  const handshake = beginE2ee();
  const accepted = E2eeServerSession.acceptHello(handshake.hello, {
    privateKeyB64: generateE2eeKeyPair().privateKeyB64, transport: "direct",
  });
  assert.ok(accepted);
  const client = handshake.complete(accepted.ready);
  assert.ok(client);
  const sealed = client.sealFrame(Buffer.from("first", "utf8"), "binary");
  const edited = Buffer.from(sealed);
  edited[NONCE_LENGTH] = (edited[NONCE_LENGTH] ?? 0) ^ 1;
  assert.equal(accepted.session.openFrame(edited, "binary"), null);
  assert.deepEqual(accepted.session.openFrame(sealed, "binary"), Buffer.from("first"));
  assert.equal(accepted.session.openFrame(sealed, "binary"), null);
});

test("E2EE 拒绝无法参与密钥交换的客户端公钥", () => {
  const { hello } = beginE2ee();
  assert.equal(E2eeServerSession.acceptHello({ ...hello, clientPublicKeyB64: Buffer.alloc(KEY_LENGTH).toString("base64") },
    { privateKeyB64: generateE2eeKeyPair().privateKeyB64, transport: "direct" }), null);
});

test("E2EE CLI 校验 daemon 公钥、握手 nonce 和通道上下文", () => {
  const keys = generateE2eeKeyPair();
  const client = createE2eeClientHandshake(keys.publicKeyB64);
  const accepted = E2eeServerSession.acceptHello(client.hello, { privateKeyB64: keys.privateKeyB64 });
  assert.ok(accepted);
  const { ready } = accepted;
  assert.ok(client.acceptReady(ready));
  assert.equal(client.acceptReady({ ...ready, desktopPublicKeyB64: generateE2eeKeyPair().publicKeyB64 }), null);
  assert.equal(client.acceptReady({ ...ready, clientNonceB64: ready.desktopNonceB64 }), null);
  assert.equal(client.acceptReady({ ...ready, context: { ...ready.context, transport: "relay" } }), null);
});

test("E2EE parseE2eeHello 拒绝格式错误的消息", () => {
  assert.equal(parseE2eeHello(null), null);
  assert.equal(parseE2eeHello({}), null);
  assert.equal(parseE2eeHello({ type: "cr_e2ee_hello", v: 2 }), null); // 版本错
  assert.equal(parseE2eeHello({ type: "wrong", v: 1 }), null);
  const valid = {
    type: "cr_e2ee_hello",
    v: 1,
    clientPublicKeyB64: "x".repeat(32),
    clientNonceB64: "y".repeat(32),
    capabilities: { framing: [1], payloadKinds: ["text", "binary"] },
    context: { protocol: E2EE_PROTOCOL, initiator: "mobile", responder: "desktop", transport: "relay" },
  };
  assert.ok(parseE2eeHello(valid), "合法消息应通过");
});

test("generateE2eeKeyPair 返回 32 字节 base64 密钥", () => {
  const kp = generateE2eeKeyPair();
  assert.equal(Buffer.from(kp.privateKeyB64, "base64").length, KEY_LENGTH);
  assert.equal(Buffer.from(kp.publicKeyB64, "base64").length, KEY_LENGTH);
});
