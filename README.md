# claude-remote

**English** · [简体中文](README.zh-CN.md)

A Claude Code host daemon and a self-hosted Relay. This guide covers deploying a public Relay and connecting a Mac or Linux machine that runs Claude Code.

The host connects outbound to the Relay, and the phone reaches the host through it. The Claude Code host needs neither a public IP nor public inbound ports. The Relay does not store session data. Use a server you control: it terminates HTTPS and can see forwarded HTTP requests, access tokens, and unencrypted content.

[Deploy the Relay](#deploy-the-relay) · [Configure the host](#configure-the-host) · [Pair and connect](#pair-and-connect) · [Manage and update](#manage-and-update) · [Troubleshooting](#troubleshooting)

## Requirements

| Location | Requirements |
| --- | --- |
| Relay server | A public Linux server, primarily validated on Debian / Ubuntu; amd64 or arm64; root or sudo access. The installer prepares Docker and Compose when needed. |
| Claude Code host | macOS or Linux, Node.js ≥ 22.13.0, and an installed and signed-in Claude Code CLI. |
| Network | Both the phone and host can reach the Relay over HTTPS. Certificate issuance and renewal may require additional ports, as described below. |

The Relay server and Claude Code host can be separate machines. The Relay cannot run sessions on behalf of an offline host or daemon.

## Deploy the Relay

### 1. Prepare the address and ports

Choose the server's public IPv4 address or your own domain. For a domain, point its DNS A record at the server first. Before running the installer, allow these ports in both your cloud security group and server firewall. The installer does not change those rules.

| Certificate setup | Required TCP ports |
| --- | --- |
| Domain with the default HTTPS port | 443 |
| Public IP with an automatically issued IP certificate | The HTTPS port (443 by default) and 80; keep 80 open for issuance and every renewal |
| Domain with a custom HTTPS port and automatic certificates | The custom port and 80 |
| Existing certificate | The chosen HTTPS port; renewal is handled by your own certificate process |

For a standalone deployment, these local ports must be available. During an interactive first-time install, if port 80 or 443 is already in use, the installer identifies the occupying service and can automatically connect to a supported Docker or systemd Caddy setup (with backup and rollback), stop a conflicting service after confirmation, or switch to an available HTTPS port such as `8443`. See [existing proxy setups (Chinese)](deploy/relay/README.md#检测到已有配置时) and [reusing an existing reverse proxy (Chinese)](deploy/relay/README.md#复用已有反向代理).

### 2. Install on a public Linux server

```sh
curl -fsSL https://raw.githubusercontent.com/xuzihan0823/claude-remote/main/deploy/relay/install.sh | sudo bash
```

On the first installation with no arguments and a controlling terminal, the script displays the detected public IPv4 address and asks for an access address:

- **Without a domain:** Check the IP and press Enter, or enter the correct public IPv4 address if detection is wrong.
- **With a domain:** Enter the domain already pointing at the server, such as `relay.example.com`.

The script checks local ports, prepares Docker, starts the Relay and Caddy, and configures HTTPS with automatic renewal. Standalone files are installed under `/opt/claude-remote-relay/` (or `/opt/claude-remote-relay-backend/` when auto-connecting to an existing Caddy). Once the service is ready, it prints the Relay address and secret for the host.

### 3. Specify an address or certificate when needed

To supply a known domain and skip the address prompt:

```sh
curl -fsSL https://raw.githubusercontent.com/xuzihan0823/claude-remote/main/deploy/relay/install.sh | sudo bash -s -- --domain relay.example.com
```

Use `--non-interactive` to disable prompts in automation, or `--proxy-guide` to print read-only steps for reusing an existing reverse proxy. Other options include `--https-port`, `--cert` / `--key`, `--auto-cert`, `--version`, and `--image`. Omitted options retain existing settings.

See the [full Relay configuration guide (Chinese)](deploy/relay/README.md) for existing certificates, custom ports, IP certificate renewal, and deployment without Docker.

## Configure the host

Run these commands on the **Mac or Linux machine that runs Claude Code**.

### 1. Install and open the console

```sh
npm install -g @anyyu/claude-remote
cr
```

The first launch of `cr` runs initialization automatically and opens the interactive console. By default, the daemon follows the lifecycle of `cr`: closing its console or terminal stops the daemon it owns. On macOS, turn on **开机自启** (Autostart) under **配置设置** (Settings) in `cr` to keep it running in the background via launchd and start at login. On Linux, keep `cr` running in `tmux` or `screen`.

### 2. Add the Relay in the console

On the `cr` home screen, open **配置设置 → 管理 Relay 节点 → 添加 Relay 节点** (Settings → Manage Relay → Add Relay), and enter the Relay root URL (such as `https://relay.example.com`) and secret printed by the server installer. The console masks the secret, hot-reloads the daemon, and reports the connection result.

Use the Relay root URL, such as `https://relay.example.com`. The system generates the phone URL ending in `/d/<deviceId>`; do not use that phone URL as the Relay root URL.

An npm installation stores host settings in `~/.claude-remote/config.env`; a source installation uses `.env` at the repository root, with an [example configuration](.env.example). The server connection secret, `RELAY_SECRET`, is separate from the phone pairing credential, `BRIDGE_TOKEN`.

## Pair and connect

Keep the host daemon online and select **手机配对** (Phone pairing) on the `cr` home screen. Scan the QR code in an installed Claude Remote client (or copy the address and token shown on the page). Paired devices synchronize addresses after a Relay is added; reconnect once if the new address has not appeared. Older daemons need a working existing route to synchronize, or a new pairing scan.

To use the Relay, select **Relay** under the device's connection preference. **自动** (Automatic) prefers an available Tailscale or LAN route. With multiple Relays, the phone selects the first successful probe and selects a route again when its current connection fails.

## Manage and update

Most daily operations are done directly inside the `cr` console:

| Console menu | Purpose |
| --- | --- |
| **配置设置 → 管理 Relay 节点** (Settings → Manage Relay) | Add, diagnose, toggle, or remove individual Relay nodes (hot-reloaded). |
| **手机配对** (Phone pairing) | View the pairing QR code, candidate addresses, and copy the access token. |
| **连接检测** (Connection check) | Check the local daemon, phone channels, Claude CLI, Relay nodes, and daemon logs. |
| **重启 daemon** (Restart daemon) | Restart the local background daemon in place. |
| **配置设置** (Settings) | Set up Tailscale, toggle **开机自启** (Autostart), adjust host/port, or reset the access token. |

Current daemons support hot reloading of Relay settings without interrupting active sessions. If you need non-interactive commands for scripts or automation, run `cr --help`.

**Update the host program:**

```sh
npm install -g @anyyu/claude-remote@latest
```

Reopen `cr` after updating. **Update the Relay server:** Rerun the installer on the server. It retains the existing secret and certificate settings, pulls the image, and restarts the service. See the [full guide (Chinese)](deploy/relay/README.md#升级) for shared reverse proxies and uninstallation.

## Troubleshooting

- **Relay URL is unreachable:** Check DNS, the public address, security groups, firewall rules, and the HTTPS certificate. On the server, inspect `cd /opt/claude-remote-relay && sudo docker compose ps`.
- **Server is online, but the host cannot connect:** Open **配置设置 → 管理 Relay 节点 → 诊断节点** (Settings → Manage Relay → Diagnose) or **连接检测** (Connection check) in `cr` to inspect status and logs. Verify the address, port, and secret against the installer output, and make sure the daemon is running.
- **Phone reports an offline device:** An online Relay does not imply an online host. Check whether the host is asleep, whether the daemon exited, and whether its Relay connection is established.
- **Host root URL returns 404 in a browser:** The daemon serves APIs and WebSocket, and does not provide a browser client at its root URL. Pair through the client.

For more configuration details, see the [Relay deployment guide](deploy/relay/README.md) and [host deployment guide](docs/deployment.md), both in Chinese.

## License

The CLI, daemon, and Relay in this repository use the [MIT License](LICENSE). The iOS client is closed source; earlier versions released under MIT retain their original license. The Claude Agent SDK is subject to [Anthropic's terms](https://code.claude.com/docs/en/legal-and-compliance).
