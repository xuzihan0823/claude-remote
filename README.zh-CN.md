# claude-remote

[English](README.md) · **简体中文**

Claude Code 主机端与自建 Relay。本页介绍如何部署公网 Relay，并让运行 Claude Code 的 Mac / Linux 主机接入。

主机主动连接 Relay，手机通过 Relay 访问主机；运行 Claude Code 的主机不需要公网 IP，也不需要开放公网入站端口。Relay 不保存会话数据。请使用自己控制的服务器：Relay 会终止 HTTPS，能够看到转发的 HTTP 请求、访问令牌及未加密的内容。

[部署 Relay](#部署-relay) · [配置主机](#配置主机) · [配对与连接](#配对与连接) · [日常管理](#日常管理) · [常见问题](#常见问题)

## 准备环境

| 位置 | 要求 |
| --- | --- |
| Relay 服务器 | 公网 Linux 服务器，主要验证 Debian / Ubuntu；支持 amd64 / arm64，需要 root 或 sudo 权限。安装脚本会按需准备 Docker 和 Compose。 |
| Claude Code 主机 | macOS / Linux，Node.js ≥ 22.13.0，已安装并登录 Claude Code CLI。 |
| 网络 | 手机和主机均能访问 Relay 的 HTTPS 地址；证书签发与续期所需端口见下文。 |

Relay 服务器与 Claude Code 主机可以是不同机器。主机或 daemon 离线时，Relay 无法代替主机运行会话。

## 部署 Relay

### 1. 准备地址并放行端口

选择服务器的公网 IPv4 或自己的域名；使用域名时，先把 DNS A 记录指向服务器。在运行安装命令前，请在云安全组和服务器防火墙中放行对应端口；安装脚本不会代为修改这些规则。

| 证书方式 | 需要放行的 TCP 端口 |
| --- | --- |
| 域名，默认 HTTPS 端口 | 443 |
| 公网 IP，自动申请 IP 证书 | HTTPS 端口（默认 443）和 80；80 用于签发和每次续期，需持续开放 |
| 域名，自定义 HTTPS 端口，自动申请证书 | 自定义端口和 80 |
| 使用已有证书 | 所选 HTTPS 端口；证书续期由你自己的签发流程负责 |

独占部署需要这些本地端口空闲。首次在终端无参数安装遇到 80 / 443 端口占用时，脚本会自动识别占用服务，并支持自动接入受支持的 Docker / systemd Caddy（含配置备份与失败回滚）、经二次确认后停止冲突服务，或改用空闲 HTTPS 端口（如 `8443`）。详见[检测到已有配置时](deploy/relay/README.md#检测到已有配置时)与[复用已有反向代理](deploy/relay/README.md#复用已有反向代理)。

### 2. 在公网 Linux 服务器安装

```sh
curl -fsSL https://raw.githubusercontent.com/xuzihan0823/claude-remote/main/deploy/relay/install.sh | sudo bash
```

首次在终端无参数安装时，脚本会展示探测到的公网 IPv4，并询问访问地址：

- **没有域名**：核对 IP 后按回车；探测不准时手动填写正确的公网 IPv4。
- **有域名**：输入已解析到服务器的域名，例如 `relay.example.com`。

脚本会检查本地端口、准备 Docker、启动 Relay 与 Caddy，并配置自动续期的 HTTPS。独占部署目录是 `/opt/claude-remote-relay/`（自动接入已有 Caddy 时独立后端目录为 `/opt/claude-remote-relay-backend/`）。服务就绪后，会打印完整的 `cr relay add` 接入命令。

### 3. 按需指定地址或证书

已知域名时，可直接指定，跳过地址询问：

```sh
curl -fsSL https://raw.githubusercontent.com/xuzihan0823/claude-remote/main/deploy/relay/install.sh | sudo bash -s -- --domain relay.example.com
```

自动化部署可用 `--non-interactive` 禁用询问，也可用 `--proxy-guide` 只读查看复用现有代理的接入步骤；其他参数包括 `--https-port`、`--cert` / `--key`、`--auto-cert`、`--version` 和 `--image`。参数省略时沿用已有配置。

已有证书、自定义端口、IP 证书续期及非 Docker 部署，见[完整 Relay 配置教程](deploy/relay/README.md)。

## 配置主机

以下命令在**运行 Claude Code 的 Mac / Linux 主机**上执行。

### 1. 安装与初始化

```sh
node --version
claude --version
npm install -g @anyyu/claude-remote
cr setup
cr
```

默认 daemon 随 `cr` 启停，关闭控制台或终端会停止其托管的 daemon。macOS 如需后台常驻与开机自启，可执行：

```sh
cr config set autostart on
```

Linux 可以在 `tmux` / `screen` 中保持 `cr` 运行，也可以用 `cr up` 在前台托管 daemon。

### 2. 添加 Relay

将服务器安装完成后打印的接入命令复制到主机执行。例如，先将下方密钥占位符替换为脚本生成的实际密钥：

```sh
cr relay add https://relay.example.com 'REPLACE_WITH_RELAY_SECRET'
cr relay status
```

也可以在 `cr` 首页打开「配置设置 → 管理 Relay 节点」，直接添加、查看诊断状态、启停或移除 Relay 节点；添加时分别输入地址和密钥，控制台会掩码显示密钥并报告连接结果。

这里填写的是 Relay 根地址，例如 `https://relay.example.com`。带 `/d/<deviceId>` 的手机访问地址由系统生成，不要用它代替 Relay 根地址。

npm 安装的主机配置保存在 `~/.claude-remote/config.env`；源码安装使用仓库根目录的 `.env`，可参考[配置示例](.env.example)。通过 `cr relay` 命令管理配置即可。`RELAY_SECRET` 是服务器接入密钥，手机配对使用的 `BRIDGE_TOKEN` 是另一份凭据。

## 配对与连接

保持主机的 daemon 在线，在 `cr` 首页选择「手机配对」，或执行：

```sh
cr pair
```

在已安装的 Claude Remote 客户端中扫码。配对码包含候选地址和主机访问令牌。已配对设备在新增 Relay 后会同步地址；若尚未出现，重新连接一次。旧版 daemon 需要在已有通道可用时完成同步，或重新扫码。

手机要经 Relay 连接时，在设备详情将「通道偏好」设为「Relay」；「自动」会优先尝试可用的 Tailscale 或局域网地址。多个 Relay 同时配置时，手机选择最先探测成功的一个，当前通道失败后重新选路。

## 日常管理

| 命令 | 用途 |
| --- | --- |
| `cr relay status` | 查看各 Relay 的连接状态及手机访问地址。 |
| `cr relay add <地址> <密钥>` | 添加节点；同地址再次添加会更新密钥，其他节点保持不变。 |
| `cr relay off` / `cr relay on` | 停用或启用全部 Relay，保留配置。 |
| `cr relay remove <地址>` | 移除指定节点，保留设备身份与其他节点。 |
| `cr relay remove --all` | 清除全部 Relay 配置及设备身份。 |
| `cr status` / `cr logs` | 查看主机状态或跟随 daemon 日志。 |

新版本 daemon 支持 Relay 配置热加载。daemon 未运行时，配置保存后在下次启动生效；不支持热加载的旧版本会提示或执行重启。

**升级主机程序：**

```sh
npm install -g @anyyu/claude-remote@latest
cr --version
```

升级后重新打开 `cr`。**升级 Relay 服务器：** 在服务器重复运行安装命令，脚本会保留已有密钥和证书配置、拉取镜像并重启服务。共享反向代理的升级与卸载步骤见[完整教程](deploy/relay/README.md#升级)。

## 常见问题

- **Relay 地址不可达**：核对域名解析、公网地址、安全组、防火墙和 HTTPS 证书；服务器检查 `cd /opt/claude-remote-relay && sudo docker compose ps`。
- **服务器在线，但主机接入失败**：在主机执行 `cr relay status` 和 `cr logs`，确认地址、端口和密钥与安装脚本输出一致，且 daemon 正在运行。
- **手机显示设备离线**：Relay 本身在线不等于主机在线。检查主机是否休眠、daemon 是否退出，以及主机到 Relay 的连接状态。
- **浏览器打开主机根地址返回 404**：daemon 提供 API 和 WebSocket，根地址不提供网页客户端。请使用客户端配对连接。

更多配置细节见[Relay 部署教程](deploy/relay/README.md)和[主机部署教程](docs/deployment.md)。

## 许可

本仓库中的 CLI、daemon 和 Relay 使用 [MIT 许可证](LICENSE)。iOS 客户端闭源；此前按 MIT 发布的版本保留原许可。Claude Agent SDK 适用 [Anthropic 条款](https://code.claude.com/docs/en/legal-and-compliance)。
