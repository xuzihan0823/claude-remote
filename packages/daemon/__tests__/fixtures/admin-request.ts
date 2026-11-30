import { request, type IncomingHttpHeaders } from "node:http";

export function adminRequest(socketPath: string, path: string, method = "GET", headers?: IncomingHttpHeaders):
Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path, method, headers, agent: false, signal: AbortSignal.timeout(3_000) }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.once("error", reject);
      res.once("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.once("error", reject);
    req.end();
  });
}
