<div align="center">

<img src="docs/images/icon.png" alt="claude-remote" width="96" />

# claude-remote

[English](README.md) · **简体中文**

### 在 iPhone 上远程查看、续聊与审批 Mac / Linux 主机上的 Claude Code 会话

**把桌面或服务器终端里的 Claude Code 带到手机上——实时镜像、双向接力、安全审批、多通道连接。**

Local-first · 只读 JSONL 历史 · Fail-closed 审批 · Tailscale / 自建 Relay

<br />

[![Node](https://img.shields.io/badge/node-%3E%3D22.13.0-339933?logo=node.js&logoColor=white)](package.json)
[![Platform](https://img.shields.io/badge/platform-macOS%20%7C%20Linux%20%2B%20iOS-000000?logo=apple&logoColor=white)](#快速开始)

<br />

[快速开始](#快速开始) ·
[详细部署文档](docs/deployment.md) ·
[屏幕截图](docs/screenshots.md) ·
[整体结构](#整体结构) ·
[安全边界](#local-first-与安全边界) ·
[自建 Relay](deploy/relay/README.md) ·
[常用命令](#cr-控制台与常用命令) ·
[开发与目录](#开发与目录约定)

<br /><br />

<img src="docs/images/hero.webp" alt="claude-remote" width="94%" />

<br />

**会话留在主机本地 · 审批永远由你掌控 · 直连与自建 Relay 自动切换**

</div>

> 浏览器客户端已移除。daemon 仅提供 API、WebSocket 和本机配对接口，根路径与网页静态资源返回 `404`。

---

## 为什么用 claude-remote？

<table>
<tr>

<td width="25%" valign="top">

### 实时镜像与续聊

直接读取主机 `~/.claude/projects/**/*.jsonl`。

手机端实时查看输出、选择模型与思考强度、上传图片/文件并续聊会话。

</td>

<td width="25%" valign="top">

### 终端与手机接力

手机与桌面/服务器共享同一份会话记录。

`cr open <id>` 可在终端用 `claude --resume` 接管；终端占用期间自动避免并发冲突。

</td>

<td width="25%" valign="top">

### Fail-closed 审批

工具调用与提问经手机端弹窗确认。

等待超时、审批取消或 daemon 重启会拒绝仍待处理的审批。

</td>

<td width="25%" valign="top">

### 多通道自动选路

支持局域网、Tailscale、自建公网 Relay 同时启用。

直连优先，断线自动重选；主机无需开放公网入站端口。

</td>

</tr>
</table>

---

## 整体结构

```text
Claude Remote iOS 客户端
   │  HTTP + WebSocket · Bearer Token
   ├── 直连通道：局域网 / Tailscale / mDNS（优先）
   └── 中转通道：https://<RELAY_HOST>/d/<deviceId> ── packages/relay（自建公网服务器）
                                                          ▲ 主机主动连出
主机 daemon (packages/daemon) ──── connector ─────────────┘
   ├── 读取 ~/.claude/projects/**/*.jsonl（只读）
   ├── 经 Agent SDK 驱动续聊（packages/agent-bridge）
   └── 审批状态机（packages/interactions，node:sqlite）
cr 命令行 (packages/cli)：全屏 TUI 控制台 · 启停 · 配对 · Relay 配置
```

---

## Local-first 与安全边界

| 项目 | 默认行为与约束 |
|---|---|
| 会话数据源 | 仅以主机 `~/.claude/projects/**/*.jsonl` 为准；daemon 只读不改写（写入仅来自 SDK resume 原生落盘） |
| 终端 / 手机互斥 | 实测 Claude Code 2.1.209：`--resume` 同 `session_id` 同文件追加；`--fork-session` 复制新文件。存活终端占用期间不抢占 |
| 审批策略 | 默认 300 秒超时拒绝；取消或重启也会拒绝待处理的审批 |
| 应用层鉴权 | 随机生成的固定 Bearer Token（`BRIDGE_TOKEN`），不自建加密协议 |
| 配对接口保护 | `/api/pair-info` 与 `/api/pair-qr.svg` 仅通过权限受限的本机管理 Socket 或 Windows Named Pipe 提供，TCP 返回 `404`，Relay 返回 `403` |
| 公网中转边界 | 无官方托管云端；Relay 仅支持部署在你自己控制的 Linux 服务器上（HTTPS 在你的服务器上解包，请勿接入不可信 Relay） |

---

## 快速开始

<table>
<tr>

<td width="25%" valign="top">

### 01

**安装 `cr`**

`npm i -g @anyyu/claude-remote` 后运行 `cr`

</td>

<td width="25%" valign="top">

### 02

**打通网络**

在 `cr` 首页打开「配置设置」。Mac 和 iPhone 连上同一个 Tailscale 网络后，选择「一键配置 Tailscale」。已有自建 Relay 时，选择「管理 Relay 节点 → 添加 Relay 节点」，按提示输入地址和密钥。

</td>

<td width="25%" valign="top">

### 03

**安装 iPhone App**

下载 Release `.ipa` 自签安装

</td>

<td width="25%" valign="top">

### 04

**手机配对**

在 `cr` 首页按 `3`（或选中「3 手机配对」并按回车）。用 iPhone 扫码，或在 App 中输入页面上的一个地址和令牌。

</td>

</tr>
</table>

### 升级 npm 安装

```sh
npm install -g @anyyu/claude-remote@latest
cr --version
```

升级后重新打开 `cr`。斜杠命令从 `0.2.0` 开始提供。

### 一键交给 Agent 自动部署

复制下方提示词发给任意终端 AI Agent（如 Claude Code / Codex），Agent 会先确认部署在**本机**还是**远程服务器**，再自动完成环境检查、安装初始化与网络通道配置：

```markdown
请帮我部署并配对 claude-remote（项目仓库：https://github.com/xuzihan0823/claude-remote）。请严格按以下步骤执行，遇到需要我授权、登录或手工操作的步骤时停下来提示我：

1. 确认部署目标（先问我，不要默认假设）：
   - 询问我打算把 claude-remote 部署在「当前本机」，还是「远程服务器（macOS / Linux）」。
   - 如果选远程服务器：向我确认 SSH 连接方式（如 host 别名或 `user@host`）并验证连通性；后续第 2–4 步均在该目标主机上执行。

2. 环境检查（只读检查，不要擅自更改目标主机系统 Node）：
   - 确认目标主机系统为 macOS 或 Linux（`uname -s`，暂不支持原生 Windows）。
   - 检查 `node -v` 是否 >= 22.13.0；如果不满足，停下来告知我需要升级 Node.js。
   - 检查 `claude --version` 是否可用；如果找不到，停下来让我先在目标主机安装并登录 Claude Code CLI。

3. 安装与初始化目标主机：
   - 如果 `command -v cr` 不存在，运行 `npm install -g @anyyu/claude-remote` 安装（如果目标主机当前就在源码仓库目录且我明确要求从源码运行，再改用 `pnpm install && node packages/cli/bin/cr.mjs setup`）。
   - 运行 `cr setup` 生成 `BRIDGE_TOKEN` 并探测 `claude` 路径。
   - 若目标主机为 macOS，询问我是否希望开机自启并在后台常驻；如果我同意，执行 `cr config set autostart on`（否则保持默认随 `cr` 启停）。若目标主机为 Linux（无 `launchd`），提醒我在 `tmux`/`screen` 中保持 `cr` 运行，或使用 `cr up` 前台托管 daemon。

4. 询问我选择哪种手机连接方式，然后按对应分支配置（不要替我默认选择）：
   - 选项 A（Tailscale Serve，无需额外服务器）：让我把目标主机和 iPhone 连上同一个 Tailscale 网络，在 `cr` 首页选择「配置设置 → 一键配置 Tailscale」。若需要浏览器授权，显示链接，等我授权后继续。
   - 选项 B（仅同一 Wi-Fi 局域网直连，主要适用于本机）：执行 `cr config set host 0.0.0.0`，按提示重启或重开 daemon 后运行 `cr pair`。
   - 选项 C（自建公网 Relay）：指导我（或经我授权后通过 SSH）在公网 Linux 服务器运行 `curl -fsSL https://raw.githubusercontent.com/xuzihan0823/claude-remote/main/deploy/relay/install.sh | sudo bash`（并放行安全组 443/80 端口）。在目标主机的「配置设置 → 管理 Relay 节点 → 添加 Relay 节点」分别输入部署得到的地址和密钥，再从首页「手机配对」扫码。
```

<div align="center">

### [查看手动步骤与详细部署文档 →](docs/deployment.md)

**支持 macOS / Linux（含服务器）· Node.js ≥ 22.13.0 · Claude Code CLI · iPhone（[下载 Release `.ipa`](https://github.com/xuzihan0823/claude-remote/releases/latest) 自签安装）**

</div>

---

## `cr` 控制台与常用命令

运行 `cr` 进入全屏控制台。在首页可用方向键加回车，或直接按数字 `1`–`7` 打开对应项。「2 配置设置」可以接入 Tailscale 或添加 Relay 节点，「5 待审批」可处理工具审批与提问；按 `/` 打开命令菜单，按 `?` 查看快捷键说明。

| 控制台命令 | 用途 |
|---|---|
| `/relay add` | 添加自建 Relay 或更新密钥。按提示输入地址和密钥，密钥用掩码显示，界面会显示连接结果。 |
| `/relay status` | 查看 Relay 连接状态和手机访问地址。 |
| `/relay on` / `/relay off` | 启用或停用 Relay，保留已保存的配置。 |
| `/pair` | 查看二维码、分类地址和令牌（支持一键复制令牌与地址）。 |
| `/logs` | 查看最近的 daemon 日志，每秒刷新。 |
| `/config` | 查看或修改 daemon 配置。 |
| `/search` | 搜索会话，按 Tab 在标题和路径搜索与全文搜索之间切换。 |

在 shell 中也可以直接运行以下子命令，用于脚本或快速操作。

| 命令 | 用途 |
|---|---|
| `cr` | 进入全屏控制台（首次运行自动初始化） |
| `cr setup` | 重新探测 `claude` 路径并检查初始化状态 |
| `cr pair [--tailscale]` | 打印配对二维码与候选地址；加 `--tailscale` 自动检测 Tailscale 直连地址，必要时配置 HTTPS Serve |
| `cr status` | 查看 daemon、launchd、通道（Tailscale / Relay）与会话状态 |
| `cr up` / `cr down` / `cr restart` | 启动 / 停止 / 重启 daemon |
| `cr config` | 查看或修改配置（`host`、`port`、`bark`、`ntfy`、`autostart` 等） |
| `cr relay add \| status \| on \| off \| remove` | 管理自建 Relay 连接 |
| `cr ls [-n 20]` / `cr search <词> [--full]` | 列出或搜索最近会话（`--full` 全文检索） |
| `cr show <id>` / `cr open <id>` | 查看会话最近消息 / 在终端 `claude --resume` 接管 |
| `cr logs` | 实时查看 daemon 日志 |

---

## 开发与目录约定

<details>
<summary><strong>展开查看源码运行、构建与测试命令</strong></summary>

<br />

### 从源码运行主机端（macOS / Linux）

```sh
git clone https://github.com/xuzihan0823/claude-remote.git
cd claude-remote
pnpm install
node packages/cli/bin/cr.mjs setup
```

- 源码模式（`repo`）配置位于仓库根目录 `.env`（可参考 [.env.example](.env.example)），`cr setup` 会在 `~/.local/bin/cr` 创建软链；npm 全局安装模式（`package`）配置位于 `~/.claude-remote/config.env`。
- 开发时 daemon 通过 `tsx` 运行（`pnpm dev`）；`pnpm build:npm` 会构建发布到 `dist/npm/` 的 CLI 与 daemon 产物。
- iOS 客户端在私有仓库维护。

### 开发检查

```sh
pnpm typecheck   # 检查工作区 TypeScript
pnpm test        # 运行主机端与 Relay 测试（统一使用 node:test / tsx --test）
pnpm build:npm   # 构建 npm 发布包
```

</details>

### 仓库目录

```text
claude-remote/
├── README.md            英文首页
├── README.zh-CN.md      中文首页、Agent 快速部署和命令说明
├── docs/                详细部署文档、屏幕截图与架构说明
├── packages/            daemon、agent-bridge、interactions、cli、relay
├── deploy/relay/        公网 Relay 一键安装与 Docker/Caddy/systemd 部署文件
└── scripts/             npm 打包、launchd 入口与历史会话修复脚本
```

---

## 开源许可

本仓库中的 CLI、daemon 和 Relay 采用 [MIT 许可证](LICENSE)。iOS 客户端闭源，先前已经按 MIT 发布的版本仍保留原许可。第三方代码继续适用各自的许可，参见 [iOS 安装包与第三方许可声明](https://github.com/xuzihan0823/claude-remote/releases/tag/v0.1.0)。Claude Agent SDK 由 npm 单独安装，适用 [Anthropic 条款](https://code.claude.com/docs/en/legal-and-compliance)。

## Friends

[Linux.Do](https://linux.do/) — A new ideal community
