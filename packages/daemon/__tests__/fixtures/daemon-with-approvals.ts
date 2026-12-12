import { ApprovalBridge } from "../../src/run/approval.js";

// Only the isolated owner process uses this entry point. Seed real waiters on its
// first pending request, with no SDK, user transcripts or test-only HTTP route.
const pending = ApprovalBridge.prototype.pending;
ApprovalBridge.prototype.pending = function () {
  ApprovalBridge.prototype.pending = pending;
  for (const requestId of ["decide", "restart"]) {
    void this.request({
      requestId, sessionKey: "fixture", userId: "owner", kind: "approval",
      toolName: "Read", input: {}, prompt: requestId,
    }, new AbortController().signal);
  }
  return pending.call(this);
};

await import("../../src/index.js");
