# 详细部署文档

本文档说明如何手动完成主机端（macOS / Linux）初始化、网络通道打通与 iPhone 客户端安装。自建 Relay 的完整参数与配置说明见 [deploy/relay/README.md](../deploy/relay/README.md)。

---

## 前置条件

- **主机（Mac 或 Linux 服务器）**：macOS / Linux（暂不支持原生 Windows）、**Node.js ≥ 22.13.0**（`interactions` 包依赖内置 `node:sqlite`）、已安装并登录 **Claude Code CLI**
- **iPhone**：从 [GitHub Releases](https://github.com/xuzihan0823/claude-remote/releases/latest) 获取 `.ipa` 安装包并使用自签工具安装
- **远程网络（跨 Wi-Fi 使用时二选一）**：
  - 主机与 iPhone 加入同一 Tailscale 网络。含内置节点的 Mac 安装包无需额外安装 Mac 客户端。
  - **有公网 Linux 服务器**：部署一份自建 **Relay**（支持无域名 IP 证书）

---

## 第一步：主机端安装与初始化

```sh
npm install -g @anyyu/claude-remote
cr
```

首次运行 `cr` 没有检测到 `BRIDGE_TOKEN` 时会自动执行初始化：
- 生成随机 `BRIDGE_TOKEN` 并写入 `~/.claude-remote/config.env`
- 自动探测本机 `claude` 可执行文件路径（支持 PATH、login shell、Homebrew、nvm/fnm/volta/bun 等）
- 启动 daemon 并进入 `cr` 全屏控制台

> 默认模式下，daemon 随 `cr` 一起启停（打开 `cr` 启动，退出即停）。
> - **macOS** 如需后台常驻与开机自启，可执行 `cr config set autostart on`（通过 `launchd` 托管）。
> - **Linux 服务器**暂不支持 `autostart`（无 `launchd`），建议在 `tmux` / `screen` 中运行 `cr`，或使用 `cr up` 在前台托管 daemon。

---

## 第二步：打通连接方式（可同时启用）

手机会把直连地址和 Relay 地址视作同一台主机的多个通道，**能直连时优先直连，不通时自动走 Relay**。

### 方案 A：Tailscale（无需额外服务器）

**Mac 内置节点**（需包含节点助手的安装包，可用 `pnpm build:npm --with-tailscale` 构建）

1. 在 iPhone 上加入 Tailscale 网络。在 Mac 上打开 `cr`，首次连接按 `3`，已有其他通道时按 `2` 进入设置。
2. 选择「内置 Tailscale」→「启用并授权」，在浏览器将此节点加入同一网络。需要管理员批准时，控制台会继续等待。
3. 节点就绪后自动进入手机配对。若终端放不下二维码，放大窗口或选择手动配对。返回菜单会保留节点，可在设置中选择「关闭节点」并确认。

**系统 Tailscale 客户端**

1. 在主机和 iPhone 上安装 Tailscale，并连接同一个 Tailscale 网络。
2. 在 `cr` 首页按 `2` 进入设置，Mac 选择「系统 Tailscale」，其他平台选择「一键配置 Tailscale」。
3. 若页面显示授权链接，在浏览器打开并启用 HTTPS Serve。若提示重试，授权后按回车。成功后直接进入配对页。窗口放不下二维码时，按提示放大终端或手动配对。

命令会先检测 daemon 发布的本机 Tailscale IP，并通过鉴权健康检查确认地址属于当前 daemon。若直连可用，就直接使用 `http://<TAILSCALE_IP>:<PORT>`，无需启用 HTTPS，也不改动监听地址或现有 Serve 配置。已配对且在线的手机会收到地址刷新通知。

daemon 可以保持默认的 `127.0.0.1`。直连不可用时，命令会复用已经指向 daemon 的私有 HTTPS Serve 地址，或在 Tailscale 的 443、8443 端口中选一个空闲端口；首次配置可能需要浏览器授权。

Tailscale 会自动处理直连和 DERP 中继，手机使用检测到的 IP 地址或配置好的 HTTPS 地址。也配置了自建 Relay 时，在 App 的「设置 → 设备 → 设备详情 → 通道偏好」选择「Relay」「Tailscale」或「自动」。切换当前设备的通道时，App 会先试连，再保存偏好。

> 只在同一个 Wi-Fi 下使用时，也可以用 `cr config set host 0.0.0.0` 开启局域网直连。默认随 `cr` 启停时，重开 `cr` 使设置生效，再运行 `cr pair`。

### 方案 B：自建公网 Relay（有 Linux 服务器时）

在公网 Linux 服务器（以 Debian / Ubuntu 为主要验证目标）上执行一行安装脚本：

```bash
curl -fsSL https://raw.githubusercontent.com/xuzihan0823/claude-remote/main/deploy/relay/install.sh | sudo bash
```

首次在终端安装时，只需填写访问地址：有域名就填域名（先解析到服务器），没有域名就核对显示的公网 IP 并回车。按提示放行安全组与防火墙端口后，脚本会自动安装依赖、启动 Relay 并配置 HTTPS。

服务就绪后，把脚本打印的完整 `cr relay add …` 命令复制到 Claude Code 主机执行，再用 `cr relay status` 确认连接。也可以在 `cr` 的「设置 → 管理 Relay 节点 → 添加 Relay 节点」中分别填写地址和密钥。

- 支持同时接入多台自有 Relay 容灾；配置热加载生效，无需重启正在进行的会话。
- 已配对手机完整连接一次（或热加载同步后）会自动获取新 Relay 地址，无需重新扫码。
- 端口放行（443 / 80）、自定义域名与国内未备案服务器指引详见 [deploy/relay/README.md](../deploy/relay/README.md)。

---

## 第三步：安装 iPhone 客户端

1. 前往 [GitHub Releases](https://github.com/xuzihan0823/claude-remote/releases/latest) 下载最新的 `.ipa` 文件。
2. 使用你常用的 iOS 自签 / 侧载工具（如 AltStore、SideStore、Sideloadly、TrollStore 或其他自签工具）对 `.ipa` 重签并安装到 iPhone。
3. 若使用个人 Apple ID 免费自签，请在 iPhone「设置 → 通用 → VPN 与设备管理」中信任对应开发者证书后再打开 App。

---

## 第四步：扫码配对

如果第二步已扫码，可以直接开始使用。需要再次配对时，在 `cr` 首页按 `3`（或选中「3 手机配对」并按回车），也可以在主机终端运行下面的命令。

```sh
cr pair
```

使用 iPhone 相机扫码（或在 App 内「添加设备」扫码），即可完成配对并同步候选连接地址。

---

## 常用排查命令

- `cr status`：查看 daemon、launchd（macOS）、Tailscale / Relay 通道与当前会话数
- `cr logs`：实时查看 daemon 日志
- `cr setup`：重新探测 `claude` 路径并检查初始化状态

更多命令与架构说明见 [README](../README.zh-CN.md) 与 [架构说明](architecture.md)。
