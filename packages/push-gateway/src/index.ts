import { createApnsClient } from "./apns.ts";
import { ConfigError, loadConfig } from "./config.ts";
import { createGateway } from "./server.ts";

function start(): void {
  const { apns, credentialSecret, port, trustProxy } = loadConfig(process.env);
  const upstream = createApnsClient(apns);
  const server = createGateway({
    credentialSecret, trustProxy, send: upstream.send,
    report: counts => console.log(JSON.stringify({ event: "push_gateway_status", counts })),
  });
  function stop(): void {
    server.close();
    server.closeAllConnections();
    upstream.close();
  }
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  server.once("close", () => {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  });
  server.on("error", () => {
    console.error("push_gateway_server_error");
    process.exitCode = 1;
    stop();
  });
  server.listen(port, "127.0.0.1");
}

try {
  start();
} catch (error) {
  console.error(error instanceof ConfigError ? error.message : "push_gateway_startup_error");
  process.exitCode = 1;
}
