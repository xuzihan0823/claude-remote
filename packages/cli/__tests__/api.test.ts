import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { WebSocketServer } from "ws";
import { E2eeServerSession, generateE2eeKeyPair } from "@claude-remote/daemon/e2ee-session";

import { connectEvents, type EventStream, type ServerFrame } from "../src/api.js";

test("CLI event stream negotiates E2EE and encrypts subscriptions when a daemon key is configured", { timeout: 5000 }, async (t) => {
  const keys = generateE2eeKeyPair();
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  t.after(() => {
    for (const socket of server.clients) socket.terminate();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  let stream: EventStream | undefined;
  const received = new Promise<ServerFrame>((resolve) => {
    stream = connectEvents(`http://127.0.0.1:${address.port}`, "fixture-token", { onFrame: resolve }, keys.publicKeyB64);
  });
  t.after(() => stream?.close());

  const peer = await new Promise<import("ws").WebSocket>((resolve) => server.once("connection", resolve));
  const next = () => new Promise<{ data: Buffer; isBinary: boolean }>((resolve, reject) => {
    peer.once("message", (data, isBinary) => {
      if (Buffer.isBuffer(data)) resolve({ data, isBinary });
      else reject(new Error("unexpected WS message representation"));
    });
  });
  const hello = await next();
  assert.equal(hello.isBinary, false);
  const accepted = E2eeServerSession.acceptHello(JSON.parse(hello.data.toString()), { privateKeyB64: keys.privateKeyB64 });
  assert.ok(accepted);
  const nextPing = next();
  peer.send(JSON.stringify(accepted.ready));
  const ping = await nextPing;
  assert.equal(ping.isBinary, true);
  assert.deepEqual(accepted.session.openFrame(ping.data, "binary"), Buffer.from('{"type":"ping"}'));

  const nextSubscription = next();
  peer.send(accepted.session.sealFrame(Buffer.from('{"type":"pong"}'), "binary"));
  const subscription = await nextSubscription;
  assert.equal(subscription.isBinary, true);
  assert.deepEqual(accepted.session.openFrame(subscription.data, "binary"), Buffer.from('{"type":"subscribe","sessionId":"*"}'));
  const status = { type: "status", sessionId: "fixture-session", status: "idle" };
  peer.send(accepted.session.sealFrame(Buffer.from(JSON.stringify(status)), "binary"));
  assert.deepEqual(await received, status);
});
