<div align="center">

<img src="docs/images/icon.png" alt="claude-remote" width="88" />

# claude-remote

**View, continue, and approve Claude Code sessions on a Mac or Linux host from your iPhone.**

**English** · [简体中文](README.zh-CN.md)

[Connection options](#connection-options) · [Quick start](#quick-start) · [The cr console and troubleshooting](#the-cr-console-and-troubleshooting) · [Security](#security)

<img src="docs/images/hero.webp" alt="Claude Remote screenshots: sidebar, chat, and home" width="94%" />

</div>

<details>
<summary>More screenshots (Workspace, Settings, Search)</summary>

<br />

<table>
<tr>
<td width="33%" align="center" valign="top">
<img src="docs/images/workspace.png" alt="Workspace Bento tiles" width="220" /><br />
<sub>Workspace: Git changes, project files, MCP, Skills, artifacts, and context</sub>
</td>
<td width="33%" align="center" valign="top">
<img src="docs/images/settings.png" alt="App settings" width="220" /><br />
<sub>Settings: paired devices, appearance, language, model, rules, and permission mode</sub>
</td>
<td width="33%" align="center" valign="top">
<img src="docs/images/search.png" alt="Session search" width="220" /><br />
<sub>Search: filter past sessions directly in the sidebar</sub>
</td>
</tr>
</table>

See all 6 screens in [Screenshots (Chinese)](docs/screenshots.md).

</details>

- **Follow and continue sessions live:** Reads `~/.claude/projects/**/*.jsonl` on your host so you can watch streaming output, reasoning blocks, tool calls, and workspace context on your phone, switch models, and send messages with image or file attachments.
- **Move cleanly between phone and terminal:** Both sides share the same local session history. Resume any session in the terminal via `claude --resume` straight from the `cr` console; the phone waits while a terminal process owns the session.
- **Fail-closed approvals and notifications:** Review tool requests and prompts from your phone. Pending approvals are denied automatically on timeout (300s default), cancellation, disconnect, or daemon restart. Supports Bark and ntfy notifications.
- **Multi-route automatic failover:** Connect over LAN, Tailscale (no extra server), or a self-hosted Relay, and enable multiple routes together. Automatic mode prefers direct routes and falls back to Relay when needed.

## Connection options

| Route | Best for | Extra server | Notes |
| --- | --- | --- | --- |
| **Tailscale** | Remote access across networks with zero server upkeep | None | Sign in to the same tailnet on host and iPhone; one-click setup in `cr` |
| **Self-hosted Relay** | Remote access without Tailscale, using your own server | Public Linux server | Outbound connection from host (no public IP or inbound ports needed); supports automatic IP certificates and multi-Relay failover |
| **LAN direct** | Same Wi-Fi network only | None | Set host listen address to `0.0.0.0` |

The Relay server and Claude Code host can be separate machines. The Relay cannot run sessions when the host is asleep or the daemon is offline.

## Quick start

**Requirements:** A macOS or Linux host with **Node.js ≥ 22.13.0** and an installed, signed-in **Claude Code CLI**, plus the iPhone client.

### 1. Install and start `cr` on the host

```sh
npm install -g @anyyu/claude-remote
cr
```

On first run, `cr` generates `BRIDGE_TOKEN` (stored in `~/.claude-remote/config.env`) and detects the `claude` executable automatically.

- By default, the daemon follows the lifecycle of `cr` (closing the console or terminal stops it).
- **macOS:** To keep the daemon running in the background and start at login (`launchd`), turn on autostart in `cr` under **设置** (Settings).
- **Linux:** Keep `cr` running inside `tmux` or `screen`, or run `cr up` in the foreground.

### 2. Enable a connection route in `cr` (can be combined)

- **Tailscale (no server needed)** — On Mac builds that include the helper, press **2 → 内置 Tailscale → 启用并授权** in `cr`. Authorize the Mac in your browser on the same tailnet as your iPhone, then scan the pairing code. For an existing client, choose **系统 Tailscale** on Mac or **一键配置 Tailscale** on other platforms.
- **Same Wi-Fi (LAN):** In `cr` under **设置** (Settings), change the listen address to `0.0.0.0` (reopen `cr` if autostart is off).
- **Self-hosted Relay:** On a public Linux server (primarily validated on Debian / Ubuntu, amd64 or arm64), allow the required TCP ports in both your cloud security group and server firewall first (TCP `443` for a domain on the default port; TCP `443` and persistent TCP `80` for automatic IP certificates or custom-port auto-certs), then run:

  ```sh
  curl -fsSL https://raw.githubusercontent.com/xuzihan0823/claude-remote/main/deploy/relay/install.sh | sudo bash
  ```

  To supply a domain non-interactively, append `-s -- --domain relay.example.com`. During an interactive first-time install, if port 80 or 443 is already in use, the installer identifies the occupying service and can automatically connect to a supported Docker or systemd Caddy setup (with backup and rollback), stop a conflicting service after confirmation, or switch to an available port such as `8443`. Once ready, open **设置 → 管理 Relay 节点 → 添加 Relay 节点** (Settings → Manage Relay → Add Relay) in `cr` and enter the URL and secret; settings hot-reload automatically. For custom ports, existing certificates, un-ICP-filed China servers, or reusing Nginx / Caddy, see the [full Relay guide (Chinese)](deploy/relay/README.md); for full host setup steps, see the [deployment guide (Chinese)](docs/deployment.md).

Press `3` on the `cr` home screen to connect your phone. If setup is needed, choose Tailscale, LAN, or your own Relay. Successful Tailscale setup opens pairing directly. Press `4` to check the host and candidate addresses, then verify the connection on your phone.

<details>
<summary><strong>Set up with a terminal AI agent (copy into Claude Code or Codex)</strong></summary>

```markdown
Help me deploy and pair claude-remote from https://github.com/xuzihan0823/claude-remote.
Prefer non-interactive CLI commands throughout—do not launch the full-screen `cr` TUI inside a non-interactive shell. Stop and wait for me whenever you need approval, sign-in, firewall changes, a browser authorization link, or a risky action. Never echo the full `BRIDGE_TOKEN` or `RELAY_SECRET` in summaries, and never modify or commit `.env` in a repo.

1. **Confirm target host:** Ask whether to deploy on this machine or a remote macOS/Linux host. For a remote host, confirm the SSH alias or address and verify connectivity first; run all subsequent host steps there.
2. **Preflight checks:** Check `uname -s` (macOS or Linux), `node -v` (must be ≥ 22.13.0), and `claude --version` (must be signed in). If anything is missing, tell me how to install or upgrade it—do not replace my system Node.js yourself.
3. **Install and keep the daemon running:**
   - Install or update with `npm install -g @anyyu/claude-remote@latest` (use `pnpm install` + `node packages/cli/bin/cr.mjs setup` only if I explicitly ask for a source install).
   - Run `cr setup` to initialize the token and detect `claude`.
   - **macOS:** Ask whether I want background persistence and login autostart. If yes, run `cr config set autostart on` and `cr up`; otherwise ask me to keep `cr` or `cr up` running in a separate terminal.
   - **Linux:** Check for `tmux` or `screen`, and with my confirmation run `cr up` inside it to keep the daemon alive.
   - Run `cr status` and verify the daemon is reachable before continuing.
4. **Configure connection routes (single route, or Tailscale + Relay together):** Ask which route(s) I want:
   - **Tailscale (no server):** Confirm both host and iPhone are on the same tailnet, then run `cr pair --tailscale`. If Tailscale Serve asks for browser approval, share the link and retry after I approve.
   - **Same Wi-Fi (LAN):** Run `cr config set host 0.0.0.0` (remind me to reopen the daemon if launchd is not enabled).
   - **Self-hosted Relay:**
     1) First ask for the server SSH details and **whether I plan to use my own domain**:
        - **No domain (public IPv4 directly; also works on un-ICP-filed servers in mainland China):** Confirm the server's public IPv4 and verify that both **TCP 443 and TCP 80** are open in the cloud security group and server firewall (port 80 must stay open for short-lived IP certificate issuance and renewal).
        - **With a domain:** Confirm the DNS A record points to the server first; allow **TCP 443** for default HTTPS (if using a domain on an un-ICP-filed mainland China server, warn me that ports 80/443 on the domain will be blocked and suggest DNS-01 certificates on a high port per `deploy/relay/README.md`, or using the public IP directly).
     2) Once confirmed, run on the server with my approval:
        `curl -fsSL https://raw.githubusercontent.com/xuzihan0823/claude-remote/main/deploy/relay/install.sh | sudo bash -s -- --domain <DOMAIN_OR_IP> --non-interactive`
     3) Take the printed URL and secret, run `cr relay add <RELAY_URL> '<RELAY_SECRET>'` on the Claude Code host (without printing the full secret in your summary), and verify with `cr relay status`.
5. **Verify and pair:**
   - Run `cr status` on the host to confirm the daemon, Claude CLI, and chosen routes are healthy.
   - Share the latest iOS client download page (https://github.com/xuzihan0823/claude-remote/releases/latest) so I can sign and install the `.ipa`.
   - Run `cr pair` (or tell me to open `cr` → Phone pairing in an interactive terminal) so I can scan the QR code on my iPhone.
```

</details>

## The `cr` console and troubleshooting

The home screen prioritizes setup, connection issues, pending approvals, or your sessions. Keys `1`–`5` always open sessions, settings, phone connection, diagnostics, and approvals in that order. Press `/` for commands or `?` for help. `/restart` and `/down` ask for confirmation. Press `q` to see how quitting affects phone access before you exit.

| Console view | What it does |
| --- | --- |
| **继续会话** (Continue a session) | Browse/filter sessions, send messages, handle tool calls, or resume locally via `claude --resume` |
| **设置** (Settings) | One-click Tailscale setup, Relay management & diagnostics, listen address, macOS autostart, and notifications |
| **连接 iPhone / 手机配对** (Phone pairing) | Scan the QR code or choose manual pairing to view addresses and reveal or copy the token |
| **连接检测** (Connection check) | All-in-one check for the local daemon, Claude CLI, Tailscale, and Relay links (central entry for diagnostics & tests) |
| **待审批** (Approvals) | Approve or deny pending tool requests and prompts directly in the terminal |
| **`/` Command palette** | Jump directly to `/check`, `/logs`, `/relay`, `/pair`, `/search`, `/restart`, and more |

<details>
<summary><strong>Shell subcommands (for scripts and non-interactive environments)</strong></summary>

| Command | Purpose |
| --- | --- |
| `cr` / `cr setup` | Open the console / re-detect `claude` and check initialization |
| `cr status` / `cr logs` | Show daemon, route, and session status / follow daemon logs |
| `cr pair [--tailscale]` | Print the pairing QR code and candidate URLs; add `--tailscale` to detect or configure Serve |
| `cr relay add \| status \| on \| off \| remove` | Add nodes, inspect connections, toggle, or remove Relays (hot-reloaded) |
| `cr ls` / `cr search <term> [--full]` / `cr open <id>` | List or search sessions, or resume in your terminal with `claude --resume` |
| `cr up` / `cr down` / `cr restart` / `cr config` | Control the daemon and edit settings (`host`, `port`, `autostart`, `bark`, `ntfy`, etc.) |

</details>

**Updating:** On the host, run `npm install -g @anyyu/claude-remote@latest` and reopen `cr`. On the Relay server, rerun the installer script—it keeps existing secrets and certificates, pulls the latest image, and restarts the service.

**Troubleshooting:**
- **Connection or route issues:** Open **连接检测** (Connection check, or `/check`) inside `cr` for a guided check; open `/logs` via `/` to inspect live daemon logs.
- **Single Relay node fails:** Open **设置 → 管理 Relay 节点 → 诊断节点** (Settings → Manage Relay → Diagnose) in `cr` for staged diagnostics; on the server, check `cd /opt/claude-remote-relay && sudo docker compose ps` along with DNS, public IP, security group, and firewall ports.
- **Phone shows host offline:** An online Relay does not mean an online host. Check whether the host is asleep, whether the daemon exited, and whether its Relay link is up.
- **Host root URL returns 404 in a browser:** Expected behavior. The daemon serves APIs, WebSocket, and local pairing endpoints only—there is no browser client.

## Security

- **Local-first, read-only history:** Session data stays on your host. The daemon only reads `~/.claude/projects/**/*.jsonl`, and the Relay stores no session data.
- **Fail-closed approvals and local pairing:** Pending approvals are denied automatically on timeout, disconnect, or restart. Pairing endpoints are accessible only locally—never over public TCP or Relay.
- **Self-hosted Relay trust boundary:** The Relay terminates HTTPS and can see forwarded requests and unencrypted content. **Only use a server you control.**

For architecture and protocol design details, see [Architecture (Chinese)](docs/architecture.md).

## License

The CLI, daemon, and Relay in this repository use the [MIT License](LICENSE). The iOS client is closed source; earlier versions released under MIT retain their original license. The Claude Agent SDK is installed separately via npm and is subject to [Anthropic's terms](https://code.claude.com/docs/en/legal-and-compliance).

## Friends

[Linux.Do](https://linux.do/) — A new ideal community
