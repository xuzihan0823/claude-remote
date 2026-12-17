// cr 入口：无参数且在 TTY 中 → 全屏 TUI；否则执行子命令。

import { render } from "ink";

import {
  cmdConfig,
  cmdDown,
  cmdLogs,
  cmdLs,
  cmdOpen,
  cmdPair,
  cmdRelay,
  cmdRestart,
  cmdSearch,
  cmdSetup,
  cmdShow,
  cmdStatus,
  cmdUninstall,
  cmdUp,
  describeError,
  HELP,
} from "./commands.js";
import { ensureDaemon, makeContext, resumeInTerminal, type Context } from "./daemon-control.js";
import { loadCliEnv } from "./env.js";
import { cmdTailscale } from "./tailscale-embedded.js";
import { App, type TuiExit, type View } from "./tui/App.js";
import { realDeps } from "./tui/deps.js";
import { createMouseScrollStdin } from "./tui/mouse-scroll.js";

const ENTER_ALT = "\x1b[?1049h\x1b[H\x1b[?1007l\x1b[?1000h\x1b[?1006h";
const LEAVE_ALT = "\x1b[?1006l\x1b[?1000l\x1b[?1007h\x1b[?1049l";

/** 原生续接前释放终端，Claude CLI 结束后重新进入会话列表。 */
async function runTui(initial: Context): Promise<void> {
  let ctx = initial;
  let view: View = "home";
  let notice = "";
  let prepare = true;
  for (;;) {
    if (prepare) {
      prepare = false;
      try {
        const note = await ensureDaemon(ctx);
        if (note !== undefined) console.log(`✓ ${note}`);
      } catch (error) {
        console.error(`✗ 启动 daemon 失败：${describeError(error)}`);
      }
    }
    let result = { kind: "quit" } as TuiExit;
    const filtered = createMouseScrollStdin(process.stdin);
    process.stdout.write(ENTER_ALT);
    const instance = render(
      <App deps={realDeps(ctx)} initialView={view} initialNotice={notice} onScroll={filtered.onScroll} onExit={(r) => (result = r)} />,
      { stdin: filtered.stdin, exitOnCtrlC: false },
    );
    try {
      await instance.waitUntilExit();
    } finally {
      instance.cleanup();
      filtered.dispose();
      process.stdout.write(LEAVE_ALT);
    }
    if (result.kind === "quit") return;
    notice = "";
    if (result.kind === "reload") {
      // 设置页改了地址/端口/token：daemon 已重启，换用新的连接参数再进 TUI
      ctx = makeContext(loadCliEnv());
      view = result.then;
      prepare = true;
      continue;
    }
    view = "sessions";
    const { session } = result;
    console.log(`接管会话 ${session.sessionId}（${session.cwd || "未知目录"}），退出 claude 后回到 cr\n`);
    try {
      const code = await resumeInTerminal(session, ctx.env.envFile);
      if (code === 127) notice = "无法启动 Claude CLI，请检查 CLAUDE_BIN 或 PATH";
      else if (code !== 0) notice = `Claude CLI 已退出（退出码 ${code}）`;
    } catch (error) {
      notice = describeError(error);
    }
  }
}

export async function main(argv: string[], binPath: string): Promise<void> {
  const [cmd, ...args] = argv;
  if (cmd === "-h" || cmd === "--help" || cmd === "help") {
    process.stdout.write(HELP);
    return;
  }
  if (cmd === "-v" || cmd === "--version") {
    console.log("cr 0.1.0");
    return;
  }

  try {
    const ctx = makeContext(loadCliEnv());
    switch (cmd) {
      case undefined:
        if (!process.stdin.isTTY || !process.stdout.isTTY) {
          process.stdout.write(HELP);
          return;
        }
        if (ctx.env.token === undefined) {
          // 首次运行：还没有 token，先走一遍 setup（生成 token、找 claude、注册 launchd）
          console.log("首次运行，先完成初始化（之后可随时 cr setup 重新执行）\n");
          await cmdSetup(ctx, binPath);
          console.log("");
          await runTui(makeContext(loadCliEnv()));
          return;
        }
        await runTui(ctx);
        return;
      case "setup":
        return await cmdSetup(ctx, binPath);
      case "up":
      case "start":
        return await cmdUp(ctx);
      case "down":
      case "stop":
        return await cmdDown(ctx);
      case "restart":
        return await cmdRestart(ctx);
      case "uninstall":
        return await cmdUninstall(ctx);
      case "status":
        return await cmdStatus(ctx);
      case "logs":
        return await cmdLogs(ctx);
      case "pair":
        return await cmdPair(ctx, args);
      case "config":
        return await cmdConfig(ctx, args);
      case "relay":
        return await cmdRelay(ctx, args);
      case "tailscale":
        return await cmdTailscale(ctx, args);
      case "ls":
        return await cmdLs(ctx, args);
      case "search":
        return await cmdSearch(ctx, args);
      case "show":
        return await cmdShow(ctx, args);
      case "open":
      case "resume":
        return await cmdOpen(ctx, args);
      default:
        console.error(`未知命令：${cmd}\n`);
        process.stdout.write(HELP);
        process.exitCode = 2;
    }
  } catch (error) {
    console.error(`✗ ${describeError(error)}`);
    process.exitCode = 1;
  }
}
