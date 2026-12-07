# 自建 relay

relay 让手机在没有 Tailscale、也不和 Mac 在同一 Wi-Fi 时，经你自己的公网服务器连到 Mac。Mac 主动连出到 relay，不需要公网 IP，也不开放入站端口。手机会把直连地址和 relay 地址当成同一台设备的多个通道，能直连时优先直连，直连不通时自动走 relay。

没有服务器就用 Tailscale，不需要 relay。两者可以同时启用。

## 安全须知

relay 会在服务器上解开 HTTPS，能看到手机请求中的 `BRIDGE_TOKEN` 和会话内容（消息、代码、附件）。请只添加自己控制的服务器。多个 relay 共用设备私钥，daemon 接入时会把私钥交给每台 relay。

relay 不保存会话数据；手机带的 token 由 Mac 上的 daemon 校验。配对接口（会返回 token 的 `/api/pair-info` 和配对二维码）经 relay 访问一律 403，只能在 Mac 本机打开。

## 三步接通

### 1. 在公网服务器运行安装命令

需要一台 Linux 服务器（主要验证 Debian / Ubuntu，支持 amd64 / arm64）。

```bash
curl -fsSL https://raw.githubusercontent.com/xuzihan0823/claude-remote/main/deploy/relay/install.sh | sudo bash
```

### 下载受限时使用镜像入口

镜像站运营者可提供一个完整安装入口，示例地址如下（请替换为运营者给出的真实地址）：

```bash
curl -fsSL https://mirror.example.com/relay-downloads/install.sh | sudo bash
```

该入口包含安装脚本、接入程序和配置模板，交互期间不再从 GitHub 二次下载这些文件。它还固定镜像清单的 SHA-256，按本机 Docker daemon 的 amd64 / arm64 架构，从同一 HTTPS 镜像站下载官方 Relay `0.1.1` 与 Caddy `2` 的归档，验证文件大小、哈希、镜像配置、标签与架构后自动导入。已匹配的本机缓存会复用，配置了镜像源后不会悄悄回退到外网仓库。

自动接入已有 Caddy 时，只在确认方案后导入 Relay 镜像；独占部署导入 Relay 和 Caddy，随后以 `--pull never` 启动。既有健康后端沿用原容器和密钥。此流程不修改 Docker daemon 的代理配置。镜像入口需要 Python 3.9 或更新版本；Docker/Compose 尚未安装时，其首次准备仍使用原有系统或官方软件源。

原 GitHub 入口和参数仍可使用。镜像模式仅支持默认官方镜像及 `latest` 入口，不与自定义 `--image` / `--version` 混用。

### 2. 填写访问地址

在全新服务器的终端中首次安装时，脚本会显示域名与 IPv4 的填写示例（包括探测到的公网 IP）并询问访问地址：

- **有域名（推荐）**：填写如 `relay.example.com`（勿带端口）。请先在 DNS 服务商把该域名的 A 记录指向服务器公网 IP。
- **没有域名**：核对显示的 IP，直接回车使用；探测不准时可手填正确的公网 IPv4。

脚本会提示需要放行的端口：域名默认使用 TCP 443，IP 地址还需要 TCP 80。请在云安全组和服务器防火墙放行；脚本不会代为修改。已有代理或共享配置时，先按[已有配置引导](#检测到已有配置时)选择接入方式。

首次无参数安装遇到 80/443 端口占用时，脚本会自动识别占用端口的进程、systemd 服务或 Docker 容器，并直接在安装过程中提供解决方式：

- **检测到已有 Caddy**：可输入 `a` 查看自动接入方案。支持的布局见下文，自动接入包含配置备份与失败回滚。
- **识别到占用本机 TCP 端口的 systemd 服务或 Docker 容器**：可输入 `s`。脚本在二次确认后复查端口归属，再停止并禁用冲突服务（或取消容器自动重启并停止），端口释放后继续标准安装。
- **改用其他 HTTPS 端口**：当 80 可用（或域名走 443）时，优先推荐已检查空闲的 `8443`，回车采用或手填端口；也可输入 `g` 查看手动复用代理指南，或 `0` 退出。

之后脚本自动准备 Docker、启动服务并配置 HTTPS，证书自动续期。配置保存在 `/opt/claude-remote-relay/`。

### 3. 复制接入命令到 Mac

服务就绪后，脚本会打印一条完整命令。复制到运行 Claude Remote 的 Mac 上执行，无需手动拼接地址或密钥：

```bash
cr relay add https://relay.example.com <脚本打印的密钥>
```

用 `cr relay status` 确认 Mac 已连接。已配对手机重新连接即可同步地址，新手机用 `cr pair` 扫码。

### 检测到已有配置时

脚本会先说明检测位置和停止原因。现有配置可能仍为其他服务提供 HTTPS，覆盖前需要先确定接入方式。

终端中的无参数安装会提供以下选项：

| 选项 | 下一步 |
|---|---|
| 1 自动接入已有 Caddy（推荐） | 识别现有代理，显示方案；确认后自动部署、接入并验证 |
| 2 查看手动接入步骤 | 显示手工部署命令和代理片段，供不支持自动接入的环境使用 |
| 3 查看全新独占部署步骤 | 显示在独立服务器上安装的步骤与端口要求 |
| 0 退出，保留现有服务 | 结束本次安装，回车默认选择此项 |

选择自动接入后，只需核对检测到的 Caddy、网络和访问地址，确认一次。脚本沿用现有 HTTPS 地址与证书，负责创建独立 Relay 后端、备份、添加路由、重载代理和检查连接；失败时会撤销本次变更并报告恢复结果。取消确认不会修改现有配置。

自动步骤只向已识别的导入目录添加一个托管路由片段，保留原 Compose、根 Caddyfile 和其他业务片段。密钥保存在 `/opt/claude-remote-relay-backend/relay.env`；私有备份位于 `/var/backups/claude-remote-relay/`。成功后会给出 Mac 接入命令，再用 `cr relay status` 确认公网连接。

自动接入需要 Python 3.9 或更新版本，支持以下已有 Caddy 环境：

- 共享目录中的 Docker Caddy：具有单一站点、单一用户自定义 bridge 网络，并通过 `/etc/caddy/sites/*.caddy` 导入业务片段时，向导入目录添加一个托管路由片段。
- 通过 bind mount 挂载 Caddyfile **所在目录**的 Docker Caddy，或宿主机 systemd `caddy.service`（`/etc/caddy/Caddyfile`）：配合指定的独立域名（如 `relay.example.com`），通过 `# BEGIN claude-remote-relay v1` 托管块追加独立站点，保留原有站点与配置文件的所有者、属组和权限，原生校验并平滑重载。Docker 仅挂载单个 Caddyfile 时，追加独立站点请走手动接入。

脚本会核验实际挂载、启动参数与 `caddy adapt` 路由。无法可靠识别、域名或路径冲突、候选不唯一时，会说明原因并返回菜单。已被现有通配域名覆盖的地址也属于域名冲突。

选择自动接入后，下载阶段会立即显示提示，每次连接最多等 5 秒、每次下载最多等 20 秒，最多尝试两次。若未定义代理或 `NO_PROXY` 等环境变量（包括空值），也没有默认 curl 配置文件，且首次下载因网络错误失败，脚本会提示并仅为这次下载尝试本机 HTTP 代理 `127.0.0.1:7890` 一次。HTTP 错误、证书验证失败和空响应不会触发换路由；下载失败会清理临时文件并返回菜单。此行为不修改系统或 Docker 的代理配置。

手动指南和独占部署指南仍只显示步骤。修改端口不能绕过共享目录保护。

无人值守安装或显式提供参数时仍会非零退出，并提示如何查看指南。也可以直接运行只读指南：

```bash
curl -fsSL https://raw.githubusercontent.com/xuzihan0823/claude-remote/main/deploy/relay/install.sh | bash -s -- --proxy-guide
```

具体接入步骤见[复用已有反向代理](#复用已有反向代理)。

### 自动化与高级用法

已知地址时可以跳过询问，直接指定：

```bash
curl -fsSL https://raw.githubusercontent.com/xuzihan0823/claude-remote/main/deploy/relay/install.sh | sudo bash -s -- --domain relay.example.com
```

无控制终端或显式提供参数时，不进入首次安装引导；未指定地址则沿用已有地址，首次安装时探测公网 IP。自动化任务也可用 `--non-interactive` 明确禁用询问。

想先审阅脚本，可以下载后再执行：

```bash
curl -fsSLO https://raw.githubusercontent.com/xuzihan0823/claude-remote/main/deploy/relay/install.sh
less install.sh
sudo bash install.sh
```

### 多个 relay 同时在线

对每台服务器执行它打印的 `cr relay add <地址> <密钥>`，daemon 会同时连接所有 relay。地址已存在时只更新该项密钥；添加和删除单个 relay 都保留设备 ID、设备私钥和配对关系。

```bash
cr relay status                       # 逐条显示状态、手机地址和连接数
cr relay remove https://old.example.com # 删除一个，保留设备身份
cr relay off                          # 全部停用，保留配置
cr relay on                           # 全部启用
cr relay remove --all                 # 删除全部配置，含设备私钥
```

只有一个 relay 时，`cr relay remove` 等同 `remove --all`；多个时必须指定地址或 `--all`。换服务器时先 `add` 新地址，再 `remove <旧地址>`，以保留设备身份。

配置变动由 daemon 热加载：命令写完配置就让运行中的 daemon 增删对应连接，未改动的连接、正在跑的轮次和手机连接都不受影响，手机也会自动同步新地址。旧版 daemon 没有这个接口时仍会重启（连接短暂断开）；daemon 没在运行时配置只做保存，下次启动生效。

多个 relay 没有优先级，手机选择最先探测成功的一个，直连仍然优先。当前 relay 故障后，手机会重新探测并切换通道；原 relay 恢复后不会主动切回。daemon 广播通道变化后手机会自动同步新地址；旧版 daemon 仍需趁旧通道可用时完整连接一次。Mac 离线或 daemon 退出时，所有 relay 都无法访问 Mac。

### 参数

| 参数 | 说明 |
|---|---|
| `--domain <域名或 IP>` | 直接指定访问地址，跳过询问 |
| `--non-interactive` | 不询问；沿用已有地址，首次安装时探测公网 IP |
| `--proxy-guide` | 只显示复用现有代理的接入步骤，不执行安装 |
| `--https-port <端口>` | 默认 443 |
| `--cert <fullchain> --key <私钥>` | 使用已有证书，不自动申请 |
| `--auto-cert` | 取消之前的 `--cert/--key`，改回自动申请 |
| `--version <标签>` | 镜像版本，默认 `latest` |
| `--image <镜像名>` | 默认 `ghcr.io/xuzihan0823/claude-remote-relay` |

参数省略时沿用上次安装的值。

### 端口与安全组

云厂商的安全组（或 `ufw` 等防火墙）需要放行 HTTPS 端口（默认 TCP 443）。使用 IP 证书，或者 HTTPS 端口不是 443 且自动申请证书时，还需要放行 TCP 80 用于证书验证，并且 80 端口不能被其它程序占用。这两种自动证书模式不能把 HTTPS 端口也设为 80。

安装前会用 `ss` 或 `lsof` 检查本地端口。缺少检查工具时，先安装 `iproute2`（提供 `ss`）或 `lsof`，再重跑安装命令。

首次无参数、带控制终端的安装会在端口冲突时识别占用服务并提供直接处理方式：若检测到已有宿主机或 Docker Caddy，可输入 `a` 自动接入；若识别到冲突的 systemd 服务或 Docker 容器，可输入 `s` 经二次确认后停止并释放端口继续安装；也可依次从 `8443`、`9443`、`10443` 中采用推荐空闲端口或手填端口（此时安全组和防火墙需放行对应端口，最终接入命令如 `https://relay.example.com:8443`）。

如果证书签发所需的 80 也被占用，脚本会说明只换 HTTPS 端口不能解决问题，并优先提供 `a` 自动接入已有 Caddy、`s` 确认停止冲突服务、`g` 复用代理指南或 `0` 退出；域名模式下，若 443 空闲则可以选择回到 443。在用户明确确认前，脚本不会停止任何现有服务。

显式提供参数、无人值守安装和已有标准部署升级保持非交互行为。自动化仍可用 `--https-port <端口>` 指定；共享配置保护始终有效。

## 升级

重复执行安装命令即可。脚本会保留密钥和证书，拉取新镜像后重启；已接入的 Mac 会自动重连，手机上不需要任何操作。

如果原安装目录已改为共享反向代理，或 Caddy 还转发其他服务，脚本会说明检测原因，并在终端中提供下一步选项。支持的 Caddy 环境可以选择自动接入；无人值守安装仍会停止。不能靠换一个端口绕过目录保护。

自动接入使用独立后端，重复运行会核验并复用已识别的容器与密钥。它的容器升级由原有 Docker 运维流程管理，不能用标准独占部署的重装命令替换共享网关。

## 卸载

以下整套卸载命令仅适用于 Relay 独占的部署。若其他服务共用 Caddy、证书卷或 Docker 网络，应保留共享资源，只移除 Relay 容器和对应转发配置。

```bash
cd /opt/claude-remote-relay && sudo docker compose down -v
```

```bash
sudo rm -rf /opt/claude-remote-relay
```

然后在 Mac 上执行 `cr relay remove <这台服务器的地址>`；确定要清除所有 relay 和设备身份时使用 `cr relay remove --all`。

## 关于 IP 证书

选择公网 IP 作为访问地址时，Caddy 向 Let's Encrypt 申请短期 IP 证书。和域名证书相比有两点不同：

- 有效期约 6 天，Caddy 会提前自动续期。服务器连续几天连不上 Let's Encrypt，证书就会过期，手机和 Mac 会连不上，恢复网络后 Caddy 会自动补签。
- 只能用 HTTP 方式验证，所以 80 端口要一直对公网开放，签发和每次续期都要用到。

服务器换了公网 IP 时，用新 IP 重新执行安装命令，再在 Mac 上执行新地址的 `cr relay add`，随后用 `cr relay remove <旧地址>` 删除旧项，避免手机继续向失效地址发送 token。

以前用 sslip.io 域名安装的服务器，升级时会沿用原来的域名。想改用 IP 证书，加上 `--domain <公网 IP>` 重新执行安装命令，再按上述步骤添加新地址并移除旧地址。

## 国内未备案的服务器

国内云服务器上，未备案的域名访问 80/443 端口会被拦截，但直接用 IP 访问不受影响，所以默认的 IP 证书方式可以直接使用。

如果想用自己的未备案域名，域名既不能走 443 端口，也不能用 80 端口完成证书验证。做法是：通过 DNS 验证签发证书，再用一个高位端口提供 HTTPS。

以阿里云 DNS 为例，用 [acme.sh](https://github.com/acmesh-official/acme.sh) 签发证书：

```bash
curl https://get.acme.sh | sh -s email=you@example.com
```

```bash
export Ali_Key="…" Ali_Secret="…"
```

```bash
~/.acme.sh/acme.sh --issue --dns dns_ali -d relay.example.com
```

```bash
mkdir -p /etc/claude-remote-relay/certs
```

```bash
~/.acme.sh/acme.sh --install-cert -d relay.example.com --fullchain-file /etc/claude-remote-relay/certs/fullchain.pem --key-file /etc/claude-remote-relay/certs/privkey.pem --reloadcmd "cd /opt/claude-remote-relay && docker compose restart caddy"
```

然后用已有证书和高位端口安装（记得在安全组放行这个端口）：

```bash
sudo bash install.sh --domain relay.example.com --https-port 8443 --cert /etc/claude-remote-relay/certs/fullchain.pem --key /etc/claude-remote-relay/certs/privkey.pem
```

acme.sh 每 60 天自动续期，续期后通过 `--reloadcmd` 重启 Caddy 加载新证书。

国内服务器拉取 GHCR 镜像较慢时，可以用 `--image` 指定镜像加速地址；Docker 安装慢时，可以先按云厂商文档装好 Docker，再执行安装脚本。

## 轮换密钥

relay 密钥泄露的后果是别人可以在你的 relay 上注册新设备，但无法冒充或读取已接入 Mac 的流量（每台 Mac 有自己的设备私钥）。

下列步骤用于标准独占部署。自动接入模式的后端使用 `/opt/claude-remote-relay-backend/relay.env`，轮换时需按该 Docker 后端的部署方式更新密钥并重建容器，然后在 Mac 更新接入配置。

标准独占部署需要轮换时：

```bash
sudo sed -i '/^RELAY_SECRET=/d' /opt/claude-remote-relay/.env
```

再执行一次安装命令，会生成新密钥并打印新的 `cr relay add` 命令，在每台 Mac 上重新执行一次即可。设备私钥不变，手机里保存的 relay 地址不需要更新。

## 复用已有反向代理

支持自动接入的 Docker Caddy 环境，运行上方安装命令并选择 `1` 即可进入确认与自动配置。下面保留其他环境所需的手动方案。

由现有代理继续负责 HTTPS 和证书，Relay 单独运行。以下是首次部署示例，需要 Docker 已安装且服务已启动、本机 8790 端口可用，并确认示例目录和容器名没有被其他服务使用。

### 1. 在独立目录准备密钥并启动 Relay

```bash
sudo install -d -m 700 /opt/claude-remote-relay-backend
sudo sh -c 'set -euC; umask 077; relay_secret=$(od -An -tx1 -N32 /dev/urandom | tr -d " \n"); test "${#relay_secret}" -eq 64; printf "RELAY_SECRET=%s\n" "$relay_secret" > /opt/claude-remote-relay-backend/relay.env'
sudo docker run -d --name claude-remote-relay-backend \
  --restart unless-stopped \
  --env-file /opt/claude-remote-relay-backend/relay.env \
  -p 127.0.0.1:8790:8790 \
  ghcr.io/xuzihan0823/claude-remote-relay:latest
```

密钥文件已存在时，生成命令会拒绝覆盖。同名容器已存在时，先核对原部署；保留原密钥，按原有方式管理该容器。

### 2. 按现有代理的运行位置接入

**代理运行在宿主机上**：上游使用 `127.0.0.1:8790`。

**代理运行在 Docker 中**：先查看代理容器的网络，将新 Relay 接入同一个用户自定义网络。替换下面的容器、网络占位符：

```bash
sudo docker ps --format '{{.Names}}  {{.Image}}'
sudo docker inspect '<CADDY_CONTAINER>' --format '{{json .NetworkSettings.Networks}}'
sudo docker network connect '<PROXY_NETWORK>' claude-remote-relay-backend
```

此时上游使用 `claude-remote-relay-backend:8790`。容器中的 `127.0.0.1` 指向容器自身，不能作为另一个容器的地址；Docker 默认的 `bridge` 网络也不提供这里需要的容器名解析。

Caddy 示例：在现有 HTTPS 站点内合并下面的片段。宿主机代理使用下方地址；Docker 代理需替换成上述容器地址。

```caddyfile
@claude_remote path /agent /d/* /healthz
handle @claude_remote {
    reverse_proxy 127.0.0.1:8790 {
        flush_interval -1
    }
}
```

这三个路径若已被其他应用使用，应为 Relay 使用独立子域名。检查现有路由优先级并验证配置后，再按原代理的方式重载。

Nginx 可在现有 HTTPS `server` 中合并下列片段，Docker 代理同样需要替换上游地址：

```nginx
location ~ ^/(agent$|d/|healthz$) {
    proxy_pass http://127.0.0.1:8790;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_buffering off;
    proxy_read_timeout 3600s;
    client_max_body_size 25m;
}
```

### 3. 验证公网入口并在 Mac 接入

将示例地址换成现有代理为 Relay 提供的 HTTPS 地址：

```bash
curl -fsS https://relay.example.com/healthz
```

应返回包含 `"ok":true` 的 JSON。随后在 Mac 执行：

```bash
cr relay add https://relay.example.com '<relay.env中的RELAY_SECRET>'
cr relay status
```

这里使用新后端密钥文件中的 `RELAY_SECRET`。公网检查与 Mac 接入成功后，才表示整条链路已打通。

## HTTPS 下载镜像站（运营者）

下载站发布固定版本的公开安装文件和镜像归档，不转发任意仓库请求，也不包含服务器的 `.env`、证书私钥或用户数据。当前包包含官方 Relay `0.1.1` 与 Caddy `2` 的 amd64 / arm64 镜像，每个组件单独归档，便于已有 Caddy 的环境只导入 Relay。

[镜像打包工作流](../../.github/workflows/relay-mirror-package.yml) 从官方仓库拉取指定架构，保存、校验并重新导入归档。amd64 还运行健康检查；arm64 校验导入后的镜像身份与架构，不在 amd64 runner 上执行 ARM 容器。构建机需支持 Docker `save --platform`；使用该工作流无需在本地准备 Docker daemon。

1. 运行 `relay-mirror-package` 工作流，下载 `relay-mirror-amd64` 和 `relay-mirror-arm64` 两个产物。
2. 使用同版本源码中的 [构建工具](build-mirror.py) 组装一个不可变发布目录。实际地址只传给构建命令，不写入公开仓库。

```bash
python3 deploy/relay/build-mirror.py assemble \
  --artifacts ./artifacts/relay-mirror-amd64 ./artifacts/relay-mirror-arm64 \
  --output ./mirror-release \
  --release release-001 \
  --base-url https://mirror.example.com/relay-downloads/releases/release-001
```

产物只有 `install.sh`、固定清单和四个镜像归档。入口内置五个安装文件并固定该发布的 HTTPS 地址和清单摘要；无需在客户端配置镜像环境变量。每次更新使用新的发布编号，旧发布目录保持不变。

3. 把产物与同版本的部署工具送到服务器的 root 私有目录，先用 [发布工具](publish-mirror.py) 预览，再应用。发布工具依赖同目录的构建、镜像校验及自动接入程序；请保留完整的同版本部署文件。

```bash
sudo python3 deploy/relay/publish-mirror.py \
  --bundle /srv/private/mirror-release \
  --base-url https://mirror.example.com/relay-downloads \
  --container '<现有Caddy容器ID>'

# 核对预览后，在同一命令末尾加 --apply 执行发布。
```

发布工具要求已有单站点 Docker Caddy，配置使用 `/etc/caddy/sites/*.caddy` 导入且该目录通过 bind mount 映射到宿主机。它只新增固定的下载片段和独立目录，保留原根配置、Compose 和其它业务片段；原生验证后平滑重载，HTTPS 字节校验通过后才切换最新安装入口。Docker daemon 不重启，目录列表不开放。已托管的下载片段也能被自动 Relay 接入安全识别。

## 不用 Docker 部署

已有反向代理（nginx / Caddy）的服务器也可以参考 [relay.service](relay.service) 用 systemd 直接运行 relay，反向代理把请求转发到 `127.0.0.1:8790`，并开启 WebSocket 支持、关闭响应缓冲。

## 镜像

镜像由 GitHub Actions（`.github/workflows/relay-image.yml`）在推送 `relay-v*` 标签或手动触发时构建，支持 amd64 与 arm64，发布到 `ghcr.io/xuzihan0823/claude-remote-relay`。fork 本仓库后可以在安装时用 `--image` 指向自己的镜像。
