<div align="center">

<img src="docs/images/icon.png" alt="claude-remote" width="88" />

# claude-remote

**在 iPhone 上远程查看、续聊与审批 Mac / Linux 主机上的 Claude Code 会话。**

[English](README.md) · **简体中文**

[连接方式](#连接方式) · [快速开始](#快速开始) · [cr 控制台与排障](#cr-控制台与排障) · [安全说明](#安全说明)

<img src="docs/images/hero.webp" alt="Claude Remote 界面预览：侧边栏、对话与主页" width="94%" />

</div>

<details>
<summary>展开查看其余界面截图（工作区 / 设置 / 搜索）</summary>

<br />

<table>
<tr>
<td width="33%" align="center" valign="top">
<img src="docs/images/workspace.png" alt="工作区 Bento 磁贴" width="220" /><br />
<sub>工作区：Git 变更、项目文件、MCP、Skills、产物与上下文</sub>
</td>
<td width="33%" align="center" valign="top">
<img src="docs/images/settings.png" alt="应用设置" width="220" /><br />
<sub>设置：已配对设备、外观、语言、模型、规则与权限模式</sub>
</td>
<td width="33%" align="center" valign="top">
<img src="docs/images/search.png" alt="对话搜索" width="220" /><br />
<sub>搜索：在侧栏快速检索历史会话</sub>
</td>
</tr>
</table>

查看完整 6 页高清预览见 [屏幕截图](docs/screenshots.md)。

</details>

- **实时镜像与续聊**：直接读取主机 `~/.claude/projects/**/*.jsonl`，在手机上实时查看流式输出、思考过程、工具调用与工作区状态，选择模型并附带图片或文件继续对话。
- **终端与手机接力**：两端共享同一份本地会话历史。在 `cr` 控制台内可随时切回终端用 `claude --resume` 接管；终端占用会话期间，手机端自动避让。
- **Fail-closed 审批与通知**：工具授权与提问请求推送到手机处理；超时（默认 300 秒）、取消或 daemon 重启均默认拒绝。支持 Bark、ntfy 通知。
- **多通道自动选路**：支持局域网直连、Tailscale（无需服务器）与自建公网 Relay，可同时启用；「自动」模式下优先直连，直连不可用时自动切换 Relay。

## 连接方式

| 方案 | 适用场景 | 额外服务器 | 说明 |
| --- | --- | --- | --- |
| **Tailscale** | 跨 Wi-Fi 远程使用，零运维成本 | 不需要 | 主机和 iPhone 登录同一 tailnet，`cr` 内一键配置 |
| **自建公网 Relay** | 不装 Tailscale，或需要自控公网中转 | 公网 Linux 服务器 | 主机主动连出，无需公网 IP 或入站端口；支持无域名自动 IP 证书与多节点容灾 |
| **局域网直连** | 仅在同一 Wi-Fi 下使用 | 不需要 | 将主机监听地址设为 `0.0.0.0` 即可直连 |

主机和 Relay 可以是不同机器；主机休眠或 daemon 退出时，Relay 无法代替主机运行会话。

## 快速开始

**前置条件**：Mac 或 Linux 主机需已安装 **Node.js ≥ 22.13.0** 与已登录的 **Claude Code CLI**；手机端使用 iPhone 客户端。

### 1. 在主机安装并启动 `cr`

```sh
npm install -g @anyyu/claude-remote
cr
```

首次运行 `cr` 会自动初始化 `BRIDGE_TOKEN`（写入 `~/.claude-remote/config.env`）并探测 `claude` 路径。

- 默认模式下 daemon 随 `cr` 启停（关闭控制台或终端即停止）。
- **macOS** 如需后台常驻与开机自启，在 `cr` 的 **设置** 中开启开机自启（由 `launchd` 托管）即可。
- **Linux** 建议在 `tmux` / `screen` 中保持 `cr` 运行，或用 `cr up` 在前台托管 daemon。

### 2. 在 `cr` 中打通连接通道（可同时启用）

- **Tailscale（无需服务器）** 在 Mac 的 `cr` 首页按 **2 → 内置 Tailscale → 启用并授权**，在浏览器中选择 iPhone 所在的 Tailscale 网络，节点就绪后扫码。内置方式仅限含节点助手的 Mac 安装包。已安装客户端可选 **系统 Tailscale**，其他平台选 **一键配置 Tailscale**。
- **同一 Wi-Fi 局域网**：在 `cr` 的 **设置** 中将监听地址改为 `0.0.0.0`（未开启开机自启时重开 `cr` 生效）。
- **自建公网 Relay**：先在公网 Linux 服务器（主要验证 Debian / Ubuntu，支持 amd64 / arm64）的云安全组与防火墙放行所需端口（绑定域名默认放行 TCP `443`；不配域名自动申请 IP 证书或自定义端口自动申请证书需同时持续放行 TCP `80`），再运行一键脚本：

  ```sh
  curl -fsSL https://raw.githubusercontent.com/xuzihan0823/claude-remote/main/deploy/relay/install.sh | sudo bash
  ```

  已知域名时可追加 `-s -- --domain relay.example.com`。首次交互安装若遇 80 / 443 端口占用，脚本会自动识别占用服务，支持自动接入已有 Docker / systemd Caddy（含备份与回滚）、确认后停止冲突服务或改用空闲端口（如 `8443`）。安装完成后，在 `cr` 首页进入 **设置 → 管理 Relay 节点 → 添加 Relay 节点** 填入地址与密钥，配置热加载生效。自定义端口、已有证书、国内未备案服务器及复用 Nginx / Caddy 见 [自建 Relay 完整教程](deploy/relay/README.md)，完整主机配置说明见 [详细部署文档](docs/deployment.md)。

在 `cr` 首页按 `3` 连接手机。尚未设置时，可选择 Tailscale、局域网或自建 Relay。Tailscale 接入成功后直接进入配对页。按 `4` 检查本机服务和候选地址，最终请在手机上确认连接。

<details>
<summary><strong>让终端 AI Agent 一键代劳部署（复制给 Claude Code / Codex）</strong></summary>

```markdown
请帮我部署并配对 claude-remote（https://github.com/xuzihan0823/claude-remote）。
全程优先使用非交互 CLI 命令，不要在非交互终端里直接启动全屏 TUI（`cr`）。遇到需要我授权、登录、放行端口、打开浏览器链接或确认风险操作时先停下来等我。不要在回复中完整回显 `BRIDGE_TOKEN` 或 `RELAY_SECRET`，也不要改动或提交仓库中的 `.env`。

1. **确认目标主机**：先问我部署在本机还是远程 macOS / Linux 主机；远程主机先确认 SSH 别名或地址并测试连通性，后续主机步骤都在目标机执行。
2. **环境预检**：检查 `uname -s`（当前支持 macOS / Linux）、`node -v`（需 ≥ 22.13.0）和 `claude --version`（需已登录）。缺少依赖时明确告诉我怎么安装或升级，不要擅自替换我的系统 Node.js。
3. **安装与保活 daemon**：
   - 未安装或版本过旧时执行 `npm install -g @anyyu/claude-remote@latest`（仅当我明确要求源码安装时才用 `pnpm install` + `node packages/cli/bin/cr.mjs setup`）。
   - 执行 `cr setup` 初始化 token 并探测 `claude` 路径。
   - **macOS**：询问是否开启后台常驻与开机自启；同意则执行 `cr config set autostart on` 并 `cr up`，否则提示我在独立终端运行 `cr` 或 `cr up`。
   - **Linux**：检查是否有 `tmux` / `screen`，经我确认后在其中启动 `cr up` 托管 daemon。
   - 运行 `cr status` 确认 daemon 在线后再进入下一步。
4. **打通连接通道（可单选，也可 Tailscale + Relay 同时启用）**：问我偏好哪种方式：
   - **Tailscale（无需服务器）**：确认主机与 iPhone 已登录同一 tailnet，运行 `cr pair --tailscale`；若提示浏览器授权启用 HTTPS Serve，把链接发我，等我授权后再重试。
   - **仅同一 Wi-Fi 局域网**：运行 `cr config set host 0.0.0.0`（未开启 launchd 时提醒我重开 daemon）。
   - **自建公网 Relay**：
     1) 先问我服务器 SSH，以及**是否准备绑定自己的域名**：
        - **不配域名（直接用公网 IP，国内未备案服务器也可用）**：确认服务器公网 IPv4，提醒并在云安全组与防火墙放行 **TCP 443 和 TCP 80**（80 用于短期 IP 证书签发和每次续期，需持续开放）。
        - **绑定域名**：先确认域名 DNS A 记录已指向服务器；默认 HTTPS 端口放行 **TCP 443**（若为国内未备案服务器坚持用域名，提醒我 80/443 会被拦截，需改走 DNS 验证签证书 + 高位端口，或改回直接用公网 IP，详见 `deploy/relay/README.md`）。
     2) 确认上述前提后，经我同意在服务器执行：
        `curl -fsSL https://raw.githubusercontent.com/xuzihan0823/claude-remote/main/deploy/relay/install.sh | sudo bash -s -- --domain <域名或IP> --non-interactive`
     3) 拿到脚本输出的地址与密钥后，在 Claude Code 主机执行 `cr relay add <RELAY_URL> '<RELAY_SECRET>'`（不要在聊天总结中回显完整密钥），再用 `cr relay status` 验证连接成功。
5. **最终验收与手机配对**：
   - 在主机执行 `cr status` 确认 daemon、Claude CLI 与所选通道均已就绪。
   - 给我最新 iOS 客户端下载页（https://github.com/xuzihan0823/claude-remote/releases/latest）提醒我自签安装 `.ipa`。
   - 运行 `cr pair`（或提示我在交互终端打开 `cr` 的「手机配对」）让我用 iPhone 扫码完成配对。
```

</details>

## `cr` 控制台与排障

首页根据当前状态优先显示首次连接、连接异常、待审批或继续会话。按 `1`–`5` 分别打开会话、设置、手机连接、连接检测和待审批。按 `/` 打开命令菜单，按 `?` 查看快捷键。用 `/restart` 或 `/down` 重启或停止服务时需确认。按 `q` 退出前可查看手机连接是否会断开。

| 控制台入口 | 做什么 |
| --- | --- |
| **继续会话** | 查看和筛选会话、发消息、处理工具调用，或直接切回本地终端接管（`claude --resume`） |
| **设置** | 一键配置 Tailscale、管理与诊断 Relay 节点，修改监听地址、开机自启（macOS）与通知参数 |
| **连接 iPhone / 手机配对** | 优先显示二维码。手动配对时可查看地址、显示或复制令牌 |
| **连接检测** | 一站式检查本机 daemon、Claude CLI、Tailscale 与 Relay 链路状态（诊断与测试统一入口） |
| **待审批** | 在终端直接批准或拒绝待授权的工具调用与提问请求 |
| **`/` 命令菜单** | 随时调用 `/check`（连接检测）、`/logs`（实时日志）、`/relay`、`/pair`、`/search`、`/restart` 等 |

<details>
<summary><strong>展开查看命令行子命令（供脚本与无交互环境使用）</strong></summary>

| 命令 | 用途 |
| --- | --- |
| `cr` / `cr setup` | 打开全屏控制台 / 重新探测 `claude` 路径与初始化状态 |
| `cr status` / `cr logs` | 查看 daemon、通道与会话状态 / 实时跟随 daemon 日志 |
| `cr pair [--tailscale]` | 打印配对二维码与候选地址；加 `--tailscale` 自动检测或配置 Serve |
| `cr relay add \| status \| on \| off \| remove` | 添加节点、查看连接状态、启停或移除自建 Relay（支持热加载） |
| `cr ls` / `cr search <词> [--full]` / `cr open <id>` | 列出、搜索会话，或在当前终端用 `claude --resume` 接管 |
| `cr up` / `cr down` / `cr restart` / `cr config` | 管理 daemon 启停与修改配置（`host`、`port`、`autostart`、`bark`、`ntfy` 等） |

</details>

**升级方式**：主机端运行 `npm install -g @anyyu/claude-remote@latest` 后重开 `cr`；自建 Relay 在服务器重跑安装脚本即可（自动保留已有密钥与证书）。

**常见问题：**
- **连不上或通道异常**：直接在 `cr` 首页打开 **连接检测**（或按 `/` 执行 `/check`）一键排查；需要看详细运行日志时按 `/` 执行 `/logs`。
- **单个 Relay 接入异常**：在 `cr` 的 **设置 → 管理 Relay 节点 → 诊断节点** 中查看分阶段诊断结果；服务器侧检查 `cd /opt/claude-remote-relay && sudo docker compose ps`，并核对域名解析、公网地址、安全组与防火墙端口。
- **手机显示设备离线**：Relay 在线不等于主机在线，请确认主机未休眠、daemon 正在运行且到 Relay 的连接已建立。
- **浏览器打开主机根地址返回 404**：符合预期。daemon 只提供 API、WebSocket 与本机配对接口，不提供网页客户端。

## 安全说明

- **本地优先，不篡改历史**：会话数据留在主机本地，daemon 对 `~/.claude/projects/**/*.jsonl` 只读，Relay 不保存任何会话内容。
- **默认拒绝与本机配对**：工具审批超时、断连或重启均自动拒绝；配对接口仅限本机访问，经公网或 Relay 无法获取配对信息。
- **自建 Relay 信任前提**：Relay 会终止 HTTPS，能看到转发的请求与未加密内容，**请只使用自己控制的服务器**。

架构与协议设计细节见 [架构说明](docs/architecture.md)。

## 许可

本仓库中的 CLI、daemon 和 Relay 采用 [MIT 许可证](LICENSE)。iOS 客户端闭源；此前按 MIT 发布的版本保留原许可。Claude Agent SDK 由 npm 单独安装，适用 [Anthropic 条款](https://code.claude.com/docs/en/legal-and-compliance)。

## Friends

[Linux.Do](https://linux.do/) — A new ideal community
