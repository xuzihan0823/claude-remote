import { execFile } from "node:child_process";

import { BUNDLED_CLAUDE_VERSION, configuredClaudeExecutable } from "@claude-remote/agent-bridge";

interface ProbeDeps {
  configuredClaudeExecutable: () => string | undefined;
  execFile: (
    file: string,
    args: string[],
    options: { timeout: number },
    callback: (error: Error | null, stdout: string) => void,
  ) => void;
}

export function probeClaudeCliVersion(
  onResult: (version: string) => void,
  deps: ProbeDeps = { configuredClaudeExecutable, execFile },
): void {
  const executable = deps.configuredClaudeExecutable();
  if (executable === undefined) {
    onResult(BUNDLED_CLAUDE_VERSION);
    return;
  }
  deps.execFile(executable, ["--version"], { timeout: 10_000 }, (error, stdout) => {
    if (error !== null) return;
    const version = stdout.trim();
    if (version !== "") onResult(version);
  });
}
