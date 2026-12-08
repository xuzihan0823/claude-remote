#!/usr/bin/env bash
# claude-remote relay 一行安装 / 升级脚本（重复执行即升级，密钥与证书保持不变）。
#
#   curl -fsSL https://raw.githubusercontent.com/xuzihan0823/claude-remote/main/deploy/relay/install.sh | sudo bash
#   curl -fsSL …/install.sh | sudo bash -s -- --domain relay.example.com
#
# 参数（全部可省略；省略时沿用上次安装的值，首次安装用默认值）：
#   --domain <域名或 IP>     首次无参数安装会询问；无域名可回车用探测到的公网 IPv4
#   --non-interactive        不询问，沿用已有地址或探测公网 IPv4（带参数调用也保持非交互）
#   --proxy-guide            只读显示复用现有代理的接入步骤，不检查环境或执行安装
#   --https-port <端口>      默认 443
#   --cert <fullchain> --key <私钥>   使用已有证书（如 acme.sh DNS 验证签发），不自动申请
#   --auto-cert              取消之前设置的 --cert/--key，改回自动申请证书
#   --version <标签>         镜像版本，默认 latest
#   --image <镜像名>         默认 ghcr.io/xuzihan0823/claude-remote-relay（拉不动时可换成镜像站地址）

set -euo pipefail

INSTALL_DIR=/opt/claude-remote-relay
ENV_FILE=$INSTALL_DIR/.env
OVERRIDE_FILE=$INSTALL_DIR/docker-compose.override.yml
RAW_BASE=${RELAY_RAW_BASE:-https://raw.githubusercontent.com/xuzihan0823/claude-remote/main/deploy/relay}
DEFAULT_IMAGE=ghcr.io/xuzihan0823/claude-remote-relay
HEALTH_TIMEOUT_S=180

log() { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m警告：\033[0m%s\n' "$*" >&2; }
die() {
  printf '\033[1;31m错误：\033[0m%s\n' "$*" >&2
  exit 1
}

# 只清理本次 mktemp 创建并核验过的 helper；本地 helper 永远不删除。
auto_proxy_tmp=""
auto_proxy_running=0
valid_auto_proxy_tmp() {
  [[ "$1" =~ ^/tmp/claude-remote-auto-proxy\.[[:alnum:]]{6,}$ ]] &&
    [ -f "$1" ] && [ ! -L "$1" ] && [ -O "$1" ]
}
cleanup_auto_proxy() {
  if [ -n "$auto_proxy_tmp" ] && valid_auto_proxy_tmp "$auto_proxy_tmp"; then
    rm -f -- "$auto_proxy_tmp"
  fi
  auto_proxy_tmp=""
}
trap 'cleanup_auto_proxy; exec 3<&-' EXIT
trap 'cleanup_auto_proxy; exec 3<&-; warn "安装已中断；修正当前阶段的问题后可重新执行。"; exit 130' INT
trap 'cleanup_auto_proxy; exec 3<&-; if [ "$auto_proxy_running" -eq 1 ]; then warn "自动接入已中断，请检查上方回滚结果与备份路径。"; else warn "安装已终止；修正当前阶段的问题后可重新执行。"; fi; exit 143' TERM

# 显式代理或绕过规则（包括空值）都由调用者决定，不自动换路由。
can_retry_helper_via_local_proxy() {
  local name config_file
  for name in http_proxy https_proxy all_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY no_proxy NO_PROXY; do
    if declare -p "$name" >/dev/null 2>&1; then
      return 1
    fi
  done
  # curl 默认配置也可能指定代理或 CA；保留配置且不读取、打印其内容。
  for name in CURL_HOME XDG_CONFIG_HOME HOME; do
    if declare -p "$name" >/dev/null 2>&1 && [ -n "${!name}" ]; then
      case "$name" in
        XDG_CONFIG_HOME) config_file="${!name}/curlrc" ;;
        *) config_file="${!name}/.curlrc" ;;
      esac
      [ ! -e "$config_file" ] && [ ! -L "$config_file" ] || return 1
    fi
  done
  return 0
}

# 使用局部回退代理下载指定 URL 到目标安全临时文件（不输出原始 curl 错误）。
curl_to_file_with_local_proxy_fallback() {
  local url=$1 dest=$2 label=$3 status=0
  curl -fsSL --connect-timeout 5 --max-time 20 --retry 0 "$url" -o "$dest" </dev/null 3<&- 2>/dev/null || status=$?
  case "$status" in
    5 | 6 | 7 | 18 | 28 | 35 | 52 | 55 | 56)
      if can_retry_helper_via_local_proxy && [ -f "$dest" ] && [ ! -L "$dest" ] && [ -O "$dest" ]; then
        if : > "$dest"; then
          warn "${label}遇到网络错误（curl ${status}）；仅本次下载通过 http://127.0.0.1:7890 重试（上限 20 秒）"
          status=0
          curl -fsSL --connect-timeout 5 --max-time 20 --retry 0 --proxy http://127.0.0.1:7890 "$url" -o "$dest" </dev/null 3<&- 2>/dev/null || status=$?
        fi
      fi
      ;;
  esac
  return "$status"
}

run_auto_proxy() {
  local helper="" local_dir="" status
  local -a helper_command
  if ! command -v python3 >/dev/null 2>&1; then
    warn "自动接入需要 Python 3.9 或更新版本；可选择 2 查看手动步骤"
    return 2
  fi
  if ! python3 -c 'import sys; sys.exit(0 if sys.version_info >= (3, 9) else 1)' </dev/null 3<&- >/dev/null 2>&1; then
    warn "Python 3 不可用或版本低于 3.9；可选择 2 查看手动步骤"
    return 2
  fi
  if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
    local_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
  fi
  if [ -n "$local_dir" ] && [ -f "$local_dir/auto-proxy.py" ]; then
    helper="$local_dir/auto-proxy.py"
  else
    auto_proxy_tmp=$(umask 077; mktemp /tmp/claude-remote-auto-proxy.XXXXXX) || {
      warn "无法创建自动接入工具的私有临时文件；可选择 2 查看手动步骤"
      return 2
    }
    if ! valid_auto_proxy_tmp "$auto_proxy_tmp"; then
      warn "自动接入工具的临时路径不安全，已停止；可选择 2 查看手动步骤"
      auto_proxy_tmp=""
      return 2
    fi
    if [[ " $* " != *" --list-sites "* ]]; then
      log "正在下载自动接入工具（连接上限 5 秒，每次下载上限 20 秒；最多尝试 2 次）"
    fi
    status=0
    # 不输出 curl 的原始错误，避免代理地址或凭据进入安装日志。
    curl_to_file_with_local_proxy_fallback "$RAW_BASE/auto-proxy.py" "$auto_proxy_tmp" "下载" || status=$?
    if [ "$status" -ne 0 ] || ! valid_auto_proxy_tmp "$auto_proxy_tmp" || [ ! -s "$auto_proxy_tmp" ]; then
      cleanup_auto_proxy
      warn "下载自动接入工具失败；可选择 2 查看手动步骤"
      return 2
    fi
    helper=$auto_proxy_tmp
  fi
  helper_command=(python3 "$helper" --legacy-dir "$INSTALL_DIR" "$@")
  # helper 自行打开 /dev/tty 确认；不得继承 curl 管道或父菜单的输入 FD。
  status=0
  auto_proxy_running=1
  "${helper_command[@]}" </dev/null 3<&- || status=$?
  auto_proxy_running=0
  cleanup_auto_proxy
  return "$status"
}

# 指南只打印命令；使用带引号的 heredoc，不能展开/执行其中的密钥生成或部署命令。
proxy_guide() {
  cat <<'GUIDE'
以下是操作步骤，尚未执行安装。
复用现有代理：保留当前 Compose/Caddy 配置，另建一个仅提供 Relay 后端的容器。
前提：Docker 已安装，宿主机 127.0.0.1:8790 可用；请先检查同名容器和目录/文件。
以下命令需由你审查后手动执行；已有同名容器、目录或 relay.env 时停止，不直接覆盖旧密钥。

1. 在服务器创建独立目录（0700）和 root 所有的 relay.env（0600），生成 64 位十六进制随机密钥：

sudo bash <<'RELAY_BACKEND'
set -euo pipefail
umask 077
set -C # noclobber：拒绝覆盖已有 relay.env
backend_dir=/opt/claude-remote-relay-backend
if [ -e "$backend_dir" ] || [ -L "$backend_dir" ]; then
  printf '%s\n' '后端目录已存在，请人工检查；未覆盖任何旧文件。' >&2
  exit 1
fi
docker info >/dev/null 2>&1 || {
  printf '%s\n' 'Docker 不可用，请先安装并启动 Docker；未创建后端目录。' >&2
  exit 1
}
if docker container inspect claude-remote-relay-backend >/dev/null 2>&1; then
  printf '%s\n' '同名容器已存在，请人工检查；未替换容器。' >&2
  exit 1
fi
mkdir -m 0700 "$backend_dir"
relay_secret=$(od -An -tx1 -N32 /dev/urandom | tr -d ' \n')
[[ "$relay_secret" =~ ^[0-9a-f]{64}$ ]]
printf 'RELAY_SECRET=%s\nRELAY_HOST=0.0.0.0\nRELAY_PORT=8790\n' "$relay_secret" > "$backend_dir/relay.env"
chmod 0600 "$backend_dir/relay.env"
unset relay_secret
docker run -d --name claude-remote-relay-backend \
  --restart unless-stopped \
  --env-file /opt/claude-remote-relay-backend/relay.env \
  -p 127.0.0.1:8790:8790 \
  ghcr.io/xuzihan0823/claude-remote-relay:latest
RELAY_BACKEND

2. 自行检查、合并并重载现有代理配置。不要用下面片段替换整个站点或原有 /app 路由。
先确认 /agent、/d/*、/healthz 的路径是否冲突；有冲突请使用独立子域名或自行审查路由。
域名 relay.example.com 是公开占位示例，不代表该域名或任何路径空闲。
宿主机上的 Caddy/Nginx 上游使用 127.0.0.1:8790。
Caddy 示例（仅将片段合并到选定站点内，保留其它业务配置）：

@relay path /agent /d/* /healthz
handle @relay {
  reverse_proxy 127.0.0.1:8790 {
    flush_interval -1
  }
}

若现有代理运行在 Docker 内，它不能用自己的 127.0.0.1 访问新 Relay。
先替换下面的占位名称，检查代理所用的用户自定义网络，再将新容器接入该网络：

sudo docker ps --format '{{.Names}}  {{.Image}}'
sudo docker inspect '<代理容器>' --format '{{json .NetworkSettings.Networks}}'
sudo docker network connect '<代理网络>' claude-remote-relay-backend

此时代理上游改用 claude-remote-relay-backend:8790；请自行确认网络、DNS 和访问权限。
脚本不会修改、删除、迁移或重载现有代理配置。完整 Nginx 样例和检查步骤：
https://github.com/xuzihan0823/claude-remote/blob/main/deploy/relay/README.md#复用已有反向代理

3. 你完成代理检查、配置合并和重载后，再从公网验证 HTTPS：

curl -fsS https://relay.example.com/healthz

验证通过后，在 Mac 上执行（将占位密钥替换为新 relay.env 内的值，妥善保管）：

cr relay add https://relay.example.com '<RELAY_SECRET>'
cr relay status
GUIDE
}

exclusive_guide() {
  cat <<'GUIDE'
以下是操作步骤，尚未执行安装。
请准备一台全新独占服务器，确认 80 和 443 端口空闲，并放行所需公网端口。
下面的命令应在该独立环境中执行，不是用于绕过当前目录保护；在原目录换端口也不能解除保护。
有域名时先将 DNS 指向新服务器；执行后按提示填写域名或公网 IPv4：

curl -fsSL https://raw.githubusercontent.com/xuzihan0823/claude-remote/main/deploy/relay/install.sh | sudo bash

当前服务器的服务和配置均保留；以上命令尚未执行。
GUIDE
}

existing_deployment() {
  local location=$1 reason=$2 choice status
  warn "$reason"
  printf '检测位置：%s\n当前配置无法确认属于可直接覆盖的标准 Relay 专用部署。\n它可能仍为其他服务提供代理，覆盖会影响这些服务；已有配置未修改。\n' "$location" >&2
  # stdin 可能仍包含 curl 管道中的脚本文本，只能从独立控制终端 FD 读取。
  if [ "$non_interactive" -eq 0 ] && { exec 3</dev/tty; } 2>/dev/null; then
    trap 'cleanup_auto_proxy; exec 3<&-; if [ "$auto_proxy_running" -eq 1 ]; then warn "自动接入已中断，请检查上方回滚结果与备份路径。"; else warn "已取消，保留现有服务和配置。"; fi; exit 130' INT
    while :; do
      printf '\n1) 自动接入已有 Caddy（推荐）\n2) 查看手动接入步骤\n3) 查看全新独占部署步骤\n0) 退出，保留现有服务\n' >&2
      printf '请选择操作 [0]：' >&2
      if ! IFS= read -r -u 3 choice; then
        exec 3<&-
        die "未收到完整选项，已取消；保留现有服务和配置"
      fi
      case "$choice" in
        1)
          status=0
          run_auto_proxy || status=$?
          case "$status" in
            0 | 3) exec 3<&-; exit 0 ;;
            2) continue ;;
            130 | 143) exec 3<&-; exit "$status" ;;
            *) exec 3<&-; exit 1 ;;
          esac
          ;;
        2) exec 3<&-; proxy_guide; exit 0 ;;
        3) exec 3<&-; exclusive_guide; exit 0 ;;
        0 | '') exec 3<&-; printf '已退出，保留现有服务和配置。\n'; exit 0 ;;
        *) warn "请输入 1、2、3 或 0；回车默认退出" ;;
      esac
    done
  fi
  cat >&2 <<'NEXT'
请保留现有配置；可以复制以下只读命令查看复用现有代理的接入步骤（不会执行安装）：
  curl -fsSL https://raw.githubusercontent.com/xuzihan0823/claude-remote/main/deploy/relay/install.sh | bash -s -- --proxy-guide
全新独占部署需要另备独立环境和空闲的 80/443 端口，不能绕过当前目录保护。
NEXT
  exit 1
}

arg_domain="" arg_port="" arg_cert="" arg_key="" arg_version="" arg_image="" auto_cert=0 show_proxy_guide=0
# 保持已有带参数的自动化调用不询问；只有首次无参数安装尝试使用控制终端。
non_interactive=0
[ $# -eq 0 ] || non_interactive=1

need_value() {
  [ $# -ge 2 ] && [ -n "$2" ] || die "参数 $1 需要一个值"
}

while [ $# -gt 0 ]; do
  case "$1" in
    --domain) need_value "$@"; arg_domain=$2; shift 2 ;;
    --https-port) need_value "$@"; arg_port=$2; shift 2 ;;
    --cert) need_value "$@"; arg_cert=$2; shift 2 ;;
    --key) need_value "$@"; arg_key=$2; shift 2 ;;
    --auto-cert) auto_cert=1; shift ;;
    --version) need_value "$@"; arg_version=$2; shift 2 ;;
    --image) need_value "$@"; arg_image=$2; shift 2 ;;
    --non-interactive) non_interactive=1; shift ;;
    --proxy-guide) show_proxy_guide=1; shift ;;
    -h | --help)
      cat <<'HELP'
用法：sudo bash install.sh [参数]（重复执行即升级）
首次无参数安装会提示填写域名（附示例）或回车使用公网 IPv4；
遇到 80/443 端口占用或已有 Caddy 服务时，可直接自动接入、确认后停止冲突服务或改用其他端口。
带参数、标准升级或无控制终端时不询问；未指定地址时沿用已有地址或探测公网 IPv4。
  --domain <域名或 IPv4>  指定访问地址（例如 relay.example.com 或 203.0.113.10）
  --non-interactive      明确关闭交互，适用于自动化
  --proxy-guide          只读显示复用现有代理的接入步骤，无需 root 或环境检查
  --https-port <端口>     HTTPS 端口，默认 443
  --cert <fullchain> --key <私钥>  使用已有证书
  --auto-cert            改回自动申请证书
  --version <标签>       镜像版本，默认 latest
  --image <镜像名>       指定镜像来源
HELP
      exit 0
      ;;
    *) die "未知参数：$1（用 --help 查看用法）" ;;
  esac
done

if [ "$show_proxy_guide" -eq 1 ]; then
  proxy_guide
  exit 0
fi

# ---------- 环境检查 ----------

log "[1/4] 检查访问地址和本地端口"
[ "$(id -u)" -eq 0 ] || die "需要 root 权限，请用 sudo bash 执行"

case "$(uname -m)" in
  x86_64 | amd64 | aarch64 | arm64) ;;
  *) die "不支持的 CPU 架构：$(uname -m)（镜像只提供 amd64 与 arm64）" ;;
esac

if [ -r /etc/os-release ]; then
  os_id=$(sed -n 's/^ID=//p' /etc/os-release | tr -d '"')
  case "$os_id" in
    ubuntu | debian) ;;
    *) warn "本脚本主要在 Debian/Ubuntu 上验证，当前系统 ${os_id:-未知}，将尽力继续" ;;
  esac
fi

command -v curl >/dev/null || die "需要 curl"

# ---------- 合并参数与已有配置 ----------

env_get() {
  [ -f "$ENV_FILE" ] || return 0
  sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1 | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'$/\1/"
}

# 目录可能已改作共享反代；升级前只读确认归属，不能靠残留 .env 或运行中的 Caddy 推断。
# 只接受脚本生成的已知模板；保留缩进和内部空白，避免改变挂载路径/指令的含义。
compose_template_text() {
  [ -f "$1" ] && [ -r "$1" ] && [ ! -L "$1" ] || return 1
  sed -e '/^[[:space:]]*#/d' -e '/^[[:space:]]*$/d' -e 's/[[:space:]]*$//' "$1"
}
standard_relay_compose() {
  local actual expected legacy_line
  actual=$(compose_template_text "$1") || return 1
  expected=$(cat <<'COMPOSE'
services:
  relay:
    image: ${RELAY_IMAGE:-ghcr.io/xuzihan0823/claude-remote-relay}:${RELAY_VERSION:-latest}
    restart: unless-stopped
    environment:
      RELAY_SECRET: ${RELAY_SECRET:?RELAY_SECRET is required}
      RELAY_HOST: 0.0.0.0
      RELAY_PORT: "8790"
    expose:
      - "8790"
  caddy:
    image: caddy:2
    restart: unless-stopped
    depends_on:
      - relay
    environment:
      RELAY_DOMAIN: ${RELAY_DOMAIN:?RELAY_DOMAIN is required}
      RELAY_TLS_MODE: ${RELAY_TLS_MODE:-acme}
    ports:
      - "${RELAY_HTTPS_PORT:-443}:443"
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy_data:/data
      - caddy_config:/config
volumes:
  caddy_data:
  caddy_config:
COMPOSE
)
  [ "$actual" = "$expected" ] && return 0
  # relay-v0.1.0 的标准模板尚无 RELAY_TLS_MODE；其余结构相同。
  legacy_line='      RELAY_TLS_MODE: ${RELAY_TLS_MODE:-acme}'
  [ "$actual" = "${expected/"$legacy_line"$'\n'/}" ]
}
standard_relay_override() {
  local actual expected legacy cert key
  actual=$(compose_template_text "$1") || return 1
  expected=$(cat <<'COMPOSE'
services:
  caddy:
    ports:
      - "80:80"
COMPOSE
)
  [ "$actual" = "$expected" ] && return 0
  cert=$(env_get RELAY_CERT_FILE)
  key=$(env_get RELAY_KEY_FILE)
  [ -n "$cert" ] && [ -n "$key" ] || return 1
  expected=$(cat <<COMPOSE
services:
  caddy:
    volumes:
      - "$cert:/certs/fullchain.pem:ro"
      - "$key:/certs/privkey.pem:ro"
COMPOSE
)
  [ "$actual" = "$expected" ] && return 0
  legacy=$(cat <<COMPOSE
services:
  caddy:
    environment:
      RELAY_TLS: "tls /certs/fullchain.pem /certs/privkey.pem"
    volumes:
      - "$cert:/certs/fullchain.pem:ro"
      - "$key:/certs/privkey.pem:ro"
COMPOSE
)
  [ "$actual" = "$legacy" ]
}

# Compose 可以通过环境变量或更高优先级文件选到其它配置，不能只检查 docker-compose.yml。
[ -z "${COMPOSE_FILE:-}" ] || existing_deployment "进程环境（COMPOSE_FILE）" "检测到自定义 COMPOSE_FILE，已停止；实际配置可能来自其他位置"
[ -z "${COMPOSE_ENV_FILES:-}" ] || existing_deployment "进程环境（COMPOSE_ENV_FILES）" "检测到自定义 COMPOSE_ENV_FILES，已停止；实际配置可能来自其他位置"
if [ -f "$ENV_FILE" ]; then
  while IFS= read -r env_line || [ -n "$env_line" ]; do
    if [[ "$env_line" =~ ^[[:space:]]*(export[[:space:]]+)?(COMPOSE_FILE|COMPOSE_ENV_FILES)([[:space:]]*[:=]|[[:space:]]*$) ]]; then
      existing_deployment "$ENV_FILE" "检测到已有配置声明 COMPOSE_FILE 或 COMPOSE_ENV_FILES，已停止；实际配置可能来自其他位置"
    fi
  done < "$ENV_FILE"
fi
for alternate in compose.yaml compose.yml docker-compose.yaml compose.override.yaml compose.override.yml docker-compose.override.yaml; do
  if [ -e "$INSTALL_DIR/$alternate" ] || [ -L "$INSTALL_DIR/$alternate" ]; then
    existing_deployment "$INSTALL_DIR/$alternate" "检测到非标准或共享的 Compose 配置，已停止；存在可能优先于标准模板的配置文件"
  fi
done
if [ -e "$INSTALL_DIR/docker-compose.yml" ] || [ -L "$INSTALL_DIR/docker-compose.yml" ]; then
  standard_relay_compose "$INSTALL_DIR/docker-compose.yml" ||
    existing_deployment "$INSTALL_DIR/docker-compose.yml" "检测到非标准或共享的 Compose 配置，已停止；内容不匹配已知专用模板，或文件不可安全读取"
fi
if [ -e "$OVERRIDE_FILE" ] || [ -L "$OVERRIDE_FILE" ]; then
  standard_relay_override "$OVERRIDE_FILE" ||
    existing_deployment "$OVERRIDE_FILE" "检测到非标准或共享的 Compose 配置，已停止；override 不匹配已知专用模板，或文件不可安全读取"
fi

standard_relay_caddyfile() {
  local line
  while IFS= read -r line || [ -n "$line" ]; do
    line=${line%%#*}
    line="${line#"${line%%[![:space:]]*}"}"
    line="${line%"${line##*[![:space:]]}"}"
    case "$line" in
      '' | '{' | '}' | '(tls-acme) {' | '(tls-ip) {' | '(tls-files) {' | \
      'default_sni {$RELAY_DOMAIN}' | 'tls {' | 'issuer acme {' | 'profile shortlived' | \
      'disable_tlsalpn_challenge' | 'tls /certs/fullchain.pem /certs/privkey.pem' | \
      '{$RELAY_DOMAIN} {' | 'import tls-{$RELAY_TLS_MODE:acme}' | '{$RELAY_TLS}' | \
      'reverse_proxy relay:8790 {' | 'flush_interval -1') ;;
      *) return 1 ;;
    esac
  done < "$1"
}

if [ -e "$INSTALL_DIR/docker-compose.yml" ]; then
  command -v docker >/dev/null || existing_deployment "$INSTALL_DIR/docker-compose.yml" "无法校验已有 Compose 配置：请先恢复 Docker，再重试；已有配置未修改"
  # 仅为只读解析提供占位值，兼容删除旧密钥后重跑轮换；不会启动容器或写入密钥。
  existing_services=$(cd "$INSTALL_DIR" && RELAY_SECRET=relay-install-preflight docker compose config --services 2>/dev/null) ||
    existing_deployment "$INSTALL_DIR/docker-compose.yml" "无法校验已有 Compose 配置：请检查 Docker Compose 和配置文件；已有配置未修改"
  has_relay=0 has_caddy=0
  while IFS= read -r service; do
    case "$service" in
      relay) [ "$has_relay" -eq 0 ] || existing_deployment "$INSTALL_DIR/docker-compose.yml" "检测到非专用 Relay 配置，已停止；服务列表包含重复的 relay"; has_relay=1 ;;
      caddy) [ "$has_caddy" -eq 0 ] || existing_deployment "$INSTALL_DIR/docker-compose.yml" "检测到非专用 Relay 配置，已停止；服务列表包含重复的 caddy"; has_caddy=1 ;;
      *) existing_deployment "$INSTALL_DIR/docker-compose.yml" "检测到非专用 Relay 配置，已停止；服务列表包含标准 relay/caddy 之外的条目" ;;
    esac
  done <<< "$existing_services"
  [ "$has_relay" -eq 1 ] && [ "$has_caddy" -eq 1 ] ||
    existing_deployment "$INSTALL_DIR/docker-compose.yml" "检测到非专用 Relay 配置，已停止；服务列表未同时包含 relay 和 caddy"
fi
if [ -e "$INSTALL_DIR/Caddyfile" ] || [ -L "$INSTALL_DIR/Caddyfile" ]; then
  [ -f "$INSTALL_DIR/Caddyfile" ] && [ -r "$INSTALL_DIR/Caddyfile" ] && [ ! -L "$INSTALL_DIR/Caddyfile" ] ||
    existing_deployment "$INSTALL_DIR/Caddyfile" "无法读取已有 Caddy 配置，已停止；文件不是可安全读取的普通文件"
  standard_relay_caddyfile "$INSTALL_DIR/Caddyfile" ||
    existing_deployment "$INSTALL_DIR/Caddyfile" "检测到非标准或共享的 Caddy 配置，已停止；包含已知专用模板之外的站点、路由或指令"
fi

is_upgrade=0
[ -f "$ENV_FILE" ] && is_upgrade=1

secret=$(env_get RELAY_SECRET)
domain=${arg_domain:-$(env_get RELAY_DOMAIN)}
https_port=${arg_port:-$(env_get RELAY_HTTPS_PORT)}
https_port=${https_port:-443}
version=${arg_version:-$(env_get RELAY_VERSION)}
version=${version:-latest}
image=${arg_image:-$(env_get RELAY_IMAGE)}
image=${image:-$DEFAULT_IMAGE}
cert_file=$(env_get RELAY_CERT_FILE)
key_file=$(env_get RELAY_KEY_FILE)

if [ "$auto_cert" -eq 1 ]; then
  [ -z "$arg_cert$arg_key" ] || die "--auto-cert 不能和 --cert/--key 同时使用"
  cert_file="" key_file=""
elif [ -n "$arg_cert$arg_key" ]; then
  [ -n "$arg_cert" ] && [ -n "$arg_key" ] || die "--cert 和 --key 必须同时提供"
  cert_file=$(realpath "$arg_cert" 2>/dev/null) || die "证书文件不存在：$arg_cert"
  key_file=$(realpath "$arg_key" 2>/dev/null) || die "私钥文件不存在：$arg_key"
fi

if [ -n "$cert_file" ]; then
  for f in "$cert_file" "$key_file"; do
    [ -f "$f" ] || die "证书文件不存在：$f"
    case "$f" in
      *[[:space:]\"\']*) die "证书路径不能包含空格或引号：$f" ;;
    esac
  done
fi

case "$https_port" in
  '' | *[!0-9]*) die "--https-port 必须是 1-65535 的整数：$https_port" ;;
esac
[ "$https_port" -ge 1 ] && [ "$https_port" -le 65535 ] || die "--https-port 超出范围：$https_port"

is_ipv4() {
  local octet
  local -a octets
  [[ "$1" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || return 1
  IFS=. read -r -a octets <<< "$1"
  for octet in "${octets[@]}"; do
    # 避免有前导零的地址被客户端当作八进制或其它地址形式。
    [[ "$octet" = 0 || "$octet" != 0* ]] || return 1
    [ "$octet" -le 255 ] || return 1
  done
}

normalize_address() {
  local value=$1
  value="${value#"${value%%[![:space:]]*}"}"
  value="${value%"${value##*[![:space:]]}"}"
  case "$value" in
    https://*) value=${value#https://} ;;
    http://*) value=${value#http://} ;;
  esac
  # 只容忍一个末尾 /；端口、其它路径、查询参数等必须明确拒绝，不能悄悄丢掉。
  value=${value%/}
  printf '%s' "$value"
}

valid_address() {
  local label
  local -a labels
  is_ipv4 "$1" && return 0
  [[ "$1" =~ ^[0-9.]+$ ]] && return 1
  [ ${#1} -le 253 ] || return 1
  [[ "$1" =~ ^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$ ]] || return 1
  [[ "$1" != *..* ]] || return 1
  IFS=. read -r -a labels <<< "$1"
  for label in "${labels[@]}"; do
    [ ${#label} -le 63 ] || return 1
    [[ "$label" =~ ^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?$ ]] || return 1
  done
}

address_error="请输入合法域名或 IPv4（例如 relay.example.com 或 203.0.113.10）；地址不能带端口、路径、空格或空的点号段（端口用 --https-port 指定）"
detect_public_ip() {
  local url ip
  for url in https://api.ipify.org https://4.ipw.cn https://ifconfig.me/ip; do
    ip=$(curl -fsS4 --max-time 5 "$url" 2>/dev/null | tr -d '[:space:]') || continue
    if is_ipv4 "$ip"; then
      printf '%s' "$ip"
      return 0
    fi
  done
  return 1
}

if [ -z "$domain" ]; then
  detected_ip=$(detect_public_ip || true)
  # stdin 可能是 bash 尚未执行的脚本文本，任何交互读取都只能用独立的控制终端 FD。
  if [ "$is_upgrade" -eq 0 ] && [ "$non_interactive" -eq 0 ] && { exec 3</dev/tty; } 2>/dev/null; then
    if [ -n "$detected_ip" ]; then
      printf '\n配置 Relay 域名或 IP（推荐填写已解析到本机的域名，无域名可直接回车使用公网 IPv4）：\n' >&2
      printf '  域名示例：relay.example.com（请先将 DNS A 记录指向 %s；勿带端口）\n' "$detected_ip" >&2
      printf '  IPv4 示例：%s（回车默认采用；使用短期 IP 证书，需 80 端口开放）\n' "$detected_ip" >&2
    else
      printf '\n配置 Relay 域名或 IP（公网 IPv4 探测失败，请手动输入域名或公网 IPv4）：\n' >&2
      printf '  域名示例：relay.example.com（请先将 DNS A 记录指向本机公网 IP；勿带端口）\n' >&2
      printf '  IPv4 示例：203.0.113.10（使用短期 IP 证书，需 80 端口开放）\n' >&2
    fi
    while :; do
      if [ -n "$detected_ip" ]; then
        printf '访问地址 [%s]（填域名如 relay.example.com，无域名直接回车）：' "$detected_ip" >&2
      else
        printf '访问地址（公网 IPv4 探测失败，请填域名如 relay.example.com 或 IPv4）：' >&2
      fi
      IFS= read -r -u 3 answer || die "未收到完整地址输入，已取消安装；请重新执行，或用 --domain 明确指定地址"
      domain=$(normalize_address "$answer")
      domain=${domain:-$detected_ip}
      valid_address "$domain" && break
      warn "$address_error"
    done
    exec 3<&-
  else
    [ -z "$cert_file" ] || die "使用 --cert/--key 时必须同时指定 --domain"
    domain=$detected_ip
    [ -n "$domain" ] || die "探测公网 IPv4 失败，请用 --domain 指定域名或 IPv4（例如 --domain relay.example.com）"
    log "使用探测到的公网 IPv4 ${domain}（可用 --domain 更正）"
  fi
fi
domain=$(normalize_address "$domain")
valid_address "$domain" || die "$address_error"

if [ -n "$cert_file" ]; then
  tls_mode=files
elif is_ipv4 "$domain"; then
  tls_mode=ip
else
  tls_mode=acme
fi

# ---------- 端口预检（安装 Docker 和写文件之前） ----------

port_in_use() {
  local listeners
  if command -v ss >/dev/null; then
    listeners=$(ss -Hltn "sport = :$1" 2>/dev/null) || die "无法检查本地端口 $1，请确认 ss 可用后重试"
    [ -n "$listeners" ]
  elif command -v lsof >/dev/null; then
    if listeners=$(lsof -nP -iTCP:"$1" -sTCP:LISTEN -t 2>&1); then
      [ -n "$listeners" ]
    else
      local status=$?
      [ "$status" -eq 1 ] && [ -z "$listeners" ] || die "无法检查本地端口 $1，请确认 lsof 可用后重试"
      return 1
    fi
  else
    die "无法检查本地端口，请先安装 iproute2（ss）或 lsof 后重试"
  fi
}

# 所有候选和最终配置共用此判断：IP 必须 HTTP-01，域名仅在 443 可用 TLS-ALPN-01。
http01_required() {
  [ "$tls_mode" = ip ] || { [ "$tls_mode" = acme ] && [ "$1" != 443 ]; }
}
if ! command -v ss >/dev/null && ! command -v lsof >/dev/null; then
  die "无法检查本地端口，请先安装 iproute2（ss）或 lsof 后重试"
fi

running=""
if command -v docker >/dev/null && [ -f "$INSTALL_DIR/docker-compose.yml" ]; then
  running=$(cd "$INSTALL_DIR" && docker compose ps -q caddy 2>/dev/null || true)
fi
relay_owns_port() {
  local bindings binding
  [ -n "$running" ] || return 1
  bindings=$(cd "$INSTALL_DIR" && docker compose port caddy "$2" 2>/dev/null) || return 1
  while IFS= read -r binding; do
    [ "${binding##*:}" != "$1" ] || return 0
  done <<< "$bindings"
  return 1
}
# 只豁免运行中 Relay 已绑定的实际端口，修改端口/证书模式后的新增端口仍检查。
https_port_busy() { port_in_use "$1" && ! relay_owns_port "$1" 443; }
http_port_busy() { port_in_use 80 && ! relay_owns_port 80 80; }

conflict_summaries=()
conflict_systemd_units=()
conflict_docker_ids=()
conflict_docker_names=()
conflict_docker_host=""
conflict_caddy_detected=0
conflict_stoppable=0

array_contains() {
  local needle=$1 item
  shift
  for item in "$@"; do
    [ "$item" != "$needle" ] || return 0
  done
  return 1
}

unit_from_pid() {
  local pid=$1 cg_line
  local system_service='^[^:]*:[^:]*:/system\.slice/([A-Za-z0-9@._-]+\.slice/)*([A-Za-z0-9@._-]+\.service)($|/)'
  if [ -f "/proc/$pid/cgroup" ] && [ -r "/proc/$pid/cgroup" ]; then
    while IFS= read -r cg_line || [ -n "$cg_line" ]; do
      if [[ "$cg_line" =~ $system_service ]]; then
        printf '%s' "${BASH_REMATCH[2]}"
        return 0
      fi
    done < "/proc/$pid/cgroup"
  fi
  return 1
}

record_port_occupant() {
  local port=$1 proc_name=$2 pid=$3 unit="" summary=""
  case "$proc_name" in
    docker-proxy | dockerd | rootlesskit) return 0 ;;
  esac
  unit=$(unit_from_pid "$pid" || true)
  if [ -n "$unit" ]; then
    summary="TCP ${port}：systemd 服务 ${unit}"
    if [ "$unit" = caddy.service ] && [ -f /etc/caddy/Caddyfile ]; then
      summary="${summary}（/etc/caddy/Caddyfile）"
    fi
    if [ "${#conflict_systemd_units[@]}" -eq 0 ] || ! array_contains "$unit" "${conflict_systemd_units[@]}"; then
      conflict_systemd_units+=("$unit")
    fi
    if [ "$unit" = caddy.service ] || [ "$proc_name" = caddy ]; then
      conflict_caddy_detected=1
    fi
  else
    summary="TCP ${port}：进程 ${proc_name}（PID ${pid}）"
    if [ "$proc_name" = caddy ]; then
      conflict_caddy_detected=1
    fi
  fi
  if [ "${#conflict_summaries[@]}" -eq 0 ] || ! array_contains "$summary" "${conflict_summaries[@]}"; then
    conflict_summaries+=("$summary")
  fi
}

inspect_port_processes() {
  local port=$1 out="" line rest proc_name pid cur_pid=""
  if command -v ss >/dev/null; then
    out=$(ss -Hltpn "sport = :$port" 2>/dev/null || true)
    while IFS= read -r line; do
      rest=$line
      while [[ "$rest" =~ \"([^\"]+)\",pid=([0-9]+) ]]; do
        proc_name=${BASH_REMATCH[1]}
        pid=${BASH_REMATCH[2]}
        record_port_occupant "$port" "$proc_name" "$pid"
        rest=${rest#*"${BASH_REMATCH[0]}"}
      done
    done <<< "$out"
  elif command -v lsof >/dev/null; then
    out=$(lsof -nP -iTCP:"$port" -sTCP:LISTEN -F pc 2>/dev/null || true)
    while IFS= read -r line; do
      case "$line" in
        p*) cur_pid=${line#p} ;;
        c*)
          proc_name=${line#c}
          if [ -n "$cur_pid" ] && [ -n "$proc_name" ]; then
            record_port_occupant "$port" "$proc_name" "$cur_pid"
          fi
          ;;
      esac
    done <<< "$out"
  fi
}

local_docker_host() {
  local endpoint
  command -v docker >/dev/null || return 1
  if [ -z "${DOCKER_CONTEXT:-}" ] && [ -n "${DOCKER_HOST:-}" ]; then
    endpoint=$DOCKER_HOST
  else
    endpoint=$(docker context inspect --format '{{.Endpoints.docker.Host}}' 2>/dev/null) || return 1
  fi
  [[ "$endpoint" == unix:///* && "$endpoint" != *$'\n'* ]] || return 1
  printf '%s' "$endpoint"
}

conflict_docker() {
  DOCKER_HOST="$conflict_docker_host" DOCKER_CONTEXT= docker "$@"
}

publishes_tcp_port() {
  local port=$1 mapping first last
  local pattern=':([0-9]+)(-([0-9]+))?->[0-9]+(-[0-9]+)?/tcp[[:space:]]*$'
  local -a mappings=()
  IFS=, read -r -a mappings <<< "$2"
  for mapping in "${mappings[@]}"; do
    if [[ "$mapping" =~ $pattern ]]; then
      first=${BASH_REMATCH[1]}
      last=${BASH_REMATCH[3]:-$first}
      if (( 10#$first <= port && port <= 10#$last )); then
        return 0
      fi
    fi
  done
  return 1
}

inspect_docker_port_containers() {
  local port=$1 rows=$2 cid cname cimage cports summary
  while IFS='|' read -r cid cname cimage cports; do
    [[ "$cid" =~ ^[a-f0-9]{64}$ ]] || continue
    if [ -n "$running" ] && { [[ "$running" == "$cid"* ]] || [[ "$cid" == "$running"* ]]; }; then
      continue
    fi
    if publishes_tcp_port "$port" "$cports"; then
      summary="TCP ${port}：Docker 容器 ${cname}（镜像 ${cimage}）"
      if [ "${#conflict_summaries[@]}" -eq 0 ] || ! array_contains "$summary" "${conflict_summaries[@]}"; then
        conflict_summaries+=("$summary")
      fi
      if [ "${#conflict_docker_ids[@]}" -eq 0 ] || ! array_contains "$cid" "${conflict_docker_ids[@]}"; then
        conflict_docker_ids+=("$cid")
        conflict_docker_names+=("$cname")
      fi
      if [[ "$cimage" =~ (^|/)caddy([:@]|$) ]] || [ "$cname" = caddy ]; then
        conflict_caddy_detected=1
      fi
    fi
  done <<< "$rows"
}

inspect_port_conflicts() {
  local p docker_rows=""
  conflict_summaries=()
  conflict_systemd_units=()
  conflict_docker_ids=()
  conflict_docker_names=()
  conflict_docker_host=$(local_docker_host || true)
  conflict_caddy_detected=0
  conflict_stoppable=0
  if [ -n "$conflict_docker_host" ]; then
    docker_rows=$(conflict_docker ps --no-trunc --format '{{.ID}}|{{.Names}}|{{.Image}}|{{.Ports}}' 2>/dev/null || true)
  fi
  for p in "$@"; do
    port_in_use "$p" || continue
    inspect_port_processes "$p"
    inspect_docker_port_containers "$p" "$docker_rows"
  done
  if [ "${#conflict_systemd_units[@]}" -gt 0 ] || [ "${#conflict_docker_ids[@]}" -gt 0 ]; then
    conflict_stoppable=1
  fi
}

print_conflict_details() {
  local item
  [ "${#conflict_summaries[@]}" -gt 0 ] || return 0
  printf '检测到以下端口占用：\n' >&2
  for item in "${conflict_summaries[@]}"; do
    printf '  - %s\n' "$item" >&2
  done
}

stop_conflicting_services() {
  local confirm unit idx cid attempt
  local confirmed_units="${conflict_systemd_units[*]:-}" confirmed_ids="${conflict_docker_ids[*]:-}"
  local confirmed_names="${conflict_docker_names[*]:-}" confirmed_host=$conflict_docker_host
  [ "$conflict_stoppable" -eq 1 ] || return 2
  printf '\n即将停止以下占用端口的服务以释放端口：\n' >&2
  for unit in ${conflict_systemd_units[@]+"${conflict_systemd_units[@]}"}; do
    printf '  - systemd 服务：%s（执行 systemctl disable --now -- %s）\n' "$unit" "$unit" >&2
  done
  for idx in ${conflict_docker_ids[@]+"${!conflict_docker_ids[@]}"}; do
    printf '  - Docker 容器：%s（%s；取消自动重启并停止）\n' "${conflict_docker_names[$idx]}" "${conflict_docker_ids[$idx]}" >&2
  done
  warn "停止这些服务会中断它们当前代理的网站或业务。"
  printf '确认停止以上服务并释放端口？[y/N]：' >&2
  if ! IFS= read -r -u 3 confirm; then
    exec 3<&-
    die "未收到完整确认输入，已取消安装；保留现有服务和配置"
  fi
  case "$confirm" in
    y | Y) ;;
    *)
      printf '已取消停止操作，保留现有服务。\n' >&2
      return 2
      ;;
  esac
  inspect_port_conflicts "$@"
  if [ "$confirmed_units" != "${conflict_systemd_units[*]:-}" ] || [ "$confirmed_ids" != "${conflict_docker_ids[*]:-}" ] || \
     [ "$confirmed_names" != "${conflict_docker_names[*]:-}" ] || [ "$confirmed_host" != "$conflict_docker_host" ]; then
    warn "确认期间端口占用方已变化，未停止服务；请重新选择。"
    print_conflict_details
    return 2
  fi
  for unit in ${conflict_systemd_units[@]+"${conflict_systemd_units[@]}"}; do
    log "停止并禁用 systemd 服务：${unit}"
    systemctl disable --now -- "$unit" >/dev/null 2>&1 || warn "停止 systemd 服务 ${unit} 失败，请手动检查"
  done
  for idx in ${conflict_docker_ids[@]+"${!conflict_docker_ids[@]}"}; do
    cid=${conflict_docker_ids[$idx]}
    log "停止 Docker 容器：${conflict_docker_names[$idx]}（${cid}）"
    if conflict_docker update --restart=no "$cid" >/dev/null 2>&1; then
      conflict_docker stop "$cid" >/dev/null 2>&1 || warn "停止 Docker 容器 ${conflict_docker_names[$idx]} 失败，请手动检查"
    else
      warn "取消 Docker 容器 ${conflict_docker_names[$idx]} 的自动重启失败，请手动检查"
    fi
  done
  for attempt in 1 2 3; do
    if ! https_port_busy "$https_port" && { ! http01_required "$https_port" || ! http_port_busy; }; then
      return 0
    fi
    sleep 1
  done
  return 1
}

ensure_docker_for_auto_proxy() {
  local confirm
  if command -v docker >/dev/null; then
    return 0
  fi
  printf '\n自动接入已有 Caddy 需要 Docker 运行独立的 Relay 后端容器。\n' >&2
  printf '是否现在安装并启动 Docker？[y/N]：' >&2
  if ! IFS= read -r -u 3 confirm; then
    exec 3<&-
    die "未收到完整确认输入，已取消安装；保留现有服务和配置"
  fi
  case "$confirm" in
    y | Y)
      log "正在安装 Docker"
      curl -fsSL https://get.docker.com | sh || {
        warn "Docker 安装失败；可先手动安装 Docker 后重试，或选择 g 查看手动步骤"
        return 1
      }
      systemctl enable --now docker >/dev/null 2>&1 || true
      command -v docker >/dev/null || {
        warn "Docker 仍不可用；请检查安装状态"
        return 1
      }
      return 0
      ;;
    *)
      printf '已取消安装 Docker，保留现有服务。\n' >&2
      return 1
      ;;
  esac
}

choose_https_port() {
  local choice recommended="" candidate http_busy=0 allow_port=1 status extra_hint="" stop_status target_domain candidate_domain reuse_flag="" sites_json="" site_line="" idx=0
  local -a busy_ports=() sites_list=()
  [ "$is_upgrade" -eq 0 ] && [ "$non_interactive" -eq 0 ] || return 1
  # 独立 FD 不消费 curl 管道中的脚本；EXIT/INT/TERM trap 均会关闭它。
  { exec 3</dev/tty; } 2>/dev/null || return 1
  warn "所需端口已被占用；保留现有服务和配置，不停止服务或修改防火墙。"
  if https_port_busy "$https_port"; then
    busy_ports+=("$https_port")
  fi
  if [ "$tls_mode" != files ] && http_port_busy; then
    http_busy=1
    if http01_required "$https_port"; then busy_ports+=(80); fi
    printf '公网 TCP 80 已被其他服务占用。IP 证书和非 443 域名自动证书都需要 80；只换 HTTPS 端口不能解决此冲突。\n' >&2
    allow_port=0
    # 仅域名的 443 可以在不占用 80 的情况下自动签证书。
    if ! http01_required 443 && ! https_port_busy 443; then
      recommended=443
      allow_port=1
    fi
  elif [ "$tls_mode" != files ]; then
    printf 'IP 证书和非 443 域名自动证书需要公网 TCP 80 持续开放；换 HTTPS 端口也不能省略。\n' >&2
  fi
  if [ "${#busy_ports[@]}" -gt 0 ]; then
    inspect_port_conflicts "${busy_ports[@]}"
    print_conflict_details
  fi
  if [ "$conflict_caddy_detected" -eq 1 ]; then
    if [ "$conflict_stoppable" -eq 1 ]; then
      printf '检测到已有 Caddy 服务；可输入 a 直接自动接入（保留原站点），或输入 s 确认后停止并释放端口。\n' >&2
    else
      printf '检测到已有 Caddy 服务；可输入 a 直接自动接入（保留原站点）。\n' >&2
    fi
  fi
  while :; do
    if [ "$allow_port" -eq 1 ] && [ "$http_busy" -eq 0 ]; then
      # 仅检查少量固定候选，不扫描端口范围；重试时刷新，避免推荐刚被占用的端口。
      recommended=""
      for candidate in 8443 9443 10443; do
        if ! https_port_busy "$candidate"; then
          recommended=$candidate
          break
        fi
      done
    fi
    extra_hint=""
    if [ "$conflict_caddy_detected" -eq 1 ]; then
      extra_hint="${extra_hint}a 自动接入已有 Caddy，"
    fi
    if [ "$conflict_stoppable" -eq 1 ]; then
      extra_hint="${extra_hint}s 停止冲突服务释放端口，"
    fi
    if [ -n "$recommended" ]; then
      printf 'HTTPS 端口选择 [%s]（回车采用已检查空闲的推荐值；手填端口，%sg 查看复用代理指南，0 退出）：' "$recommended" "$extra_hint" >&2
    elif [ "$allow_port" -eq 1 ]; then
      printf 'HTTPS 端口选择（固定候选均忙，请手填端口；%sg 查看复用代理指南，0 退出）：' "$extra_hint" >&2
    elif [ -n "$extra_hint" ]; then
      printf 'HTTPS 端口选择（80 冲突，请输入 %sg 查看复用代理指南，或 0 退出）：' "$extra_hint" >&2
    else
      printf 'HTTPS 端口选择（80 冲突，请输入 g 查看复用代理指南，或 0 退出）：' >&2
    fi
    if ! IFS= read -r -u 3 choice; then
      exec 3<&-
      die "未收到完整端口输入，已取消安装；保留现有服务和配置"
    fi
    case "$choice" in
      0) exec 3<&-; printf '已退出，保留现有服务和配置。\n'; exit 0 ;;
      g | G) exec 3<&-; proxy_guide; exit 0 ;;
      a | A)
        if [ "$conflict_caddy_detected" -ne 1 ]; then
          warn "当前未检测到可自动接入的 Caddy 服务；请重新选择"
          continue
        fi
        if ! ensure_docker_for_auto_proxy; then
          continue
        fi
        target_domain=$domain
        reuse_flag=""
        if is_ipv4 "$target_domain"; then
          printf '\n向已有 Caddy 接入可使用新域名，或直接回车尝试以 IP 证书（%s）自动接入。\n' "$target_domain" >&2
          printf '请输入接入域名（例如 relay.example.com；直接回车沿用 %s）：' "$target_domain" >&2
          if ! IFS= read -r -u 3 candidate_domain; then
            exec 3<&-
            die "未收到完整域名输入，已取消安装；保留现有服务和配置"
          fi
          candidate_domain=$(normalize_address "$candidate_domain")
          if [ -n "$candidate_domain" ]; then
            if ! valid_address "$candidate_domain"; then
              warn "$address_error"
              continue
            fi
            target_domain=$candidate_domain
          fi
        fi
        while :; do
          status=0
          if [ -n "$reuse_flag" ]; then
            run_auto_proxy --mode auto --domain "$target_domain" "$reuse_flag" || status=$?
          else
            run_auto_proxy --mode auto --domain "$target_domain" || status=$?
          fi
          case "$status" in
            0 | 3) exec 3<&-; exit 0 ;;
            2)
              sites_json=""
              sites_list=()
              if [ -z "$reuse_flag" ]; then
                sites_json=$(run_auto_proxy --mode auto --list-sites 2>/dev/null || true)
                if [ -n "$sites_json" ] && command -v python3 >/dev/null 2>&1; then
                  while IFS= read -r site_line; do
                    [ -n "$site_line" ] && sites_list+=("$site_line")
                  done < <(printf '%s\n' "$sites_json" | python3 -c 'import json,sys
for line in reversed(sys.stdin.read().splitlines()):
  line = line.strip()
  if not line.startswith("{"):
    continue
  try:
    data = json.loads(line)
  except Exception:
    continue
  if isinstance(data, dict) and isinstance(data.get("sites"), list):
    for s in data["sites"]:
      if isinstance(s, str) and s:
        print(s)
    break' 2>/dev/null || true)
                fi
              fi
              if [ "${#sites_list[@]}" -gt 0 ]; then
                printf '\n检测到以下已有 HTTPS 站点可直接挂载 Relay 路由（仅接管 /agent、/d/*、/healthz，保留原站点其它页面）：\n' >&2
                for idx in "${!sites_list[@]}"; do
                  printf '  %d) %s\n' "$((idx + 1))" "${sites_list[$idx]}" >&2
                done
                printf '请输入序号 [1-%d] 复用已有站点，输入新域名，或直接回车返回端口选择：' "${#sites_list[@]}" >&2
                if ! IFS= read -r -u 3 candidate_domain; then
                  exec 3<&-
                  die "未收到完整输入，已取消安装；保留现有服务和配置"
                fi
                candidate_domain=$(printf '%s' "$candidate_domain" | tr -d '[:space:]')
                if [ -z "$candidate_domain" ]; then
                  break
                elif [[ "$candidate_domain" =~ ^[1-9][0-9]*$ ]] && [ "$candidate_domain" -le "${#sites_list[@]}" ]; then
                  target_domain=${sites_list[$((candidate_domain - 1))]}
                  reuse_flag=--reuse-site
                  continue
                else
                  candidate_domain=$(normalize_address "$candidate_domain")
                  if ! valid_address "$candidate_domain"; then
                    warn "$address_error"
                    break
                  fi
                  target_domain=$candidate_domain
                  reuse_flag=""
                  continue
                fi
              fi
              break
              ;;
            130 | 143) exec 3<&-; exit "$status" ;;
            *) exec 3<&-; exit 1 ;;
          esac
        done
        continue
        ;;
      s | S)
        if [ "$conflict_stoppable" -ne 1 ]; then
          warn "未能识别可安全停止的服务或容器；请手动停止占用进程，或改选其他端口 / g / 0"
          continue
        fi
        stop_status=0
        stop_conflicting_services "${busy_ports[@]}" || stop_status=$?
        if [ "$stop_status" -eq 0 ]; then
          log "冲突服务已停止，所需端口已释放，继续安装。"
          exec 3<&-
          return 0
        elif [ "$stop_status" -eq 1 ]; then
          warn "端口仍被占用，可能还有其他进程监听；请检查后重新选择。"
          busy_ports=()
          http_busy=0
          allow_port=1
          recommended=""
          if https_port_busy "$https_port"; then
            busy_ports+=("$https_port")
          fi
          if [ "$tls_mode" != files ] && http_port_busy; then
            http_busy=1
            if http01_required "$https_port"; then busy_ports+=(80); fi
            allow_port=0
            if ! http01_required 443 && ! https_port_busy 443; then
              recommended=443
              allow_port=1
            fi
          fi
          if [ "${#busy_ports[@]}" -gt 0 ]; then
            inspect_port_conflicts "${busy_ports[@]}"
            print_conflict_details
          fi
        fi
        continue
        ;;
      '') choice=$recommended ;;
    esac
    if [ "$allow_port" -eq 0 ]; then
      if [ -n "$extra_hint" ]; then
        warn "80 端口冲突尚未解决；请输入 ${extra_hint}g 或 0"
      else
        warn "80 端口冲突尚未解决；请输入 g 或 0"
      fi
      continue
    fi
    if ! [[ "$choice" =~ ^[1-9][0-9]{0,4}$ ]] || [ "$choice" -gt 65535 ]; then
      warn "请输入 1-65535 的整数，不能有前导零；也可输入 g 或 0"
      continue
    fi
    if http01_required "$choice" && [ "$choice" -eq 80 ]; then
      warn "自动申请证书需要独立的 80 端口，HTTPS 不能同时使用 80"
      continue
    fi
    if [ "$http_busy" -eq 1 ] && http01_required "$choice"; then
      warn "该 HTTPS 端口仍需要已被占用的 80；请选择 443、g 或 0"
      continue
    fi
    if https_port_busy "$choice"; then
      warn "端口 $choice 已被占用，请重新选择；保留现有服务"
      continue
    fi
    https_port=$choice
    exec 3<&-
    return 0
  done
}

if https_port_busy "$https_port"; then
  choose_https_port || {
    inspect_port_conflicts "$https_port"
    print_conflict_details
    die "端口 $https_port 已被占用，请用 --https-port 换一个端口；脚本不会修改现有反代或防火墙"
  }
fi
if http01_required "$https_port" && http_port_busy; then
  choose_https_port || {
    inspect_port_conflicts 80
    print_conflict_details
    if [ "$tls_mode" = ip ]; then
      die "IP 证书签发和续期需要 80 端口，但已被占用；请用 --domain 选择域名，或用 --cert/--key 提供已有证书"
    fi
    die "非 443 端口自动申请证书需要 80 端口，但已被占用；请用 --https-port 443，或用 --cert/--key 提供已有证书"
  }
fi
# 端口重选完成后统一计算，预检、放行提示和 Compose override 使用同一结果。
need_http01=0
if http01_required "$https_port"; then need_http01=1; fi
if [ "$need_http01" -eq 1 ] && [ "$https_port" -eq 80 ]; then
  die "自动申请证书需要独立的 80 端口，HTTPS 不能同时使用 80；请用 --https-port 443 或其它端口"
fi
printf '请在云厂商安全组和服务器防火墙放行 TCP %s' "$https_port"
[ "$need_http01" -eq 0 ] || printf ' 和 80（证书签发与续期需要）'
printf '。这里只检查本地占用，不验证公网可达性。\n'
[ "$tls_mode" != ip ] || echo "IP 证书约 6 天有效，Caddy 自动续期需要 80 端口持续开放。"

# ---------- Docker 与配置 ----------

log "[2/4] 准备 Docker 和配置"
if ! command -v docker >/dev/null; then
  log "未检测到 Docker，使用 Docker 官方脚本安装"
  curl -fsSL https://get.docker.com | sh || die "Docker 安装失败，请检查网络或手动安装 Docker 后重试"
fi
systemctl enable --now docker >/dev/null 2>&1 || true
if ! docker compose version >/dev/null 2>&1; then
  log "安装 docker compose 插件"
  if command -v apt-get >/dev/null; then
    apt-get update -qq && apt-get install -y -qq docker-compose-plugin
  elif command -v dnf >/dev/null; then
    dnf install -y -q docker-compose-plugin
  fi
  docker compose version >/dev/null 2>&1 || die "缺少 docker compose 插件，请手动安装后重试"
fi
if [ -z "$secret" ]; then
  secret=$(od -An -tx1 -N32 /dev/urandom | tr -d ' \n')
  [ ${#secret} -eq 64 ] || die "生成密钥失败"
fi

# ---------- 写入安装目录 ----------

mkdir -p "$INSTALL_DIR"
umask 077

script_dir=""
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
  script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
fi

fetch_file() {
  local name=$1 tmp status=0
  tmp=$(mktemp "$INSTALL_DIR/.$name.XXXXXX")
  if [ -n "$script_dir" ] && [ -f "$script_dir/$name" ]; then
    cp "$script_dir/$name" "$tmp"
  else
    curl_to_file_with_local_proxy_fallback "$RAW_BASE/$name" "$tmp" "下载 $name " || status=$?
    if [ "$status" -ne 0 ] || [ ! -s "$tmp" ]; then
      rm -f "$tmp"
      die "下载 $RAW_BASE/$name 失败"
    fi
  fi
  chmod 644 "$tmp"
  mv "$tmp" "$INSTALL_DIR/$name"
}

log "写入配置到 $INSTALL_DIR"
fetch_file docker-compose.yml
fetch_file Caddyfile

tmp_env=$(mktemp "$INSTALL_DIR/.env.XXXXXX")
cat >"$tmp_env" <<EOF
# 由 install.sh 生成；重复执行 install.sh 会保留 RELAY_SECRET。
RELAY_IMAGE=$image
RELAY_VERSION=$version
RELAY_SECRET=$secret
RELAY_DOMAIN=$domain
RELAY_TLS_MODE=$tls_mode
RELAY_HTTPS_PORT=$https_port
RELAY_CERT_FILE=$cert_file
RELAY_KEY_FILE=$key_file
EOF
chmod 600 "$tmp_env"
mv "$tmp_env" "$ENV_FILE"

if [ -n "$cert_file" ]; then
  cat >"$OVERRIDE_FILE" <<EOF
# 由 install.sh 生成：使用已有证书。
services:
  caddy:
    volumes:
      - "$cert_file:/certs/fullchain.pem:ro"
      - "$key_file:/certs/privkey.pem:ro"
EOF
elif [ "$need_http01" -eq 1 ]; then
  cat >"$OVERRIDE_FILE" <<EOF
# 由 install.sh 生成：IP 证书或 HTTPS 不在 443 时，自动申请证书需要公网能访问 80 端口（HTTP-01 验证）。
services:
  caddy:
    ports:
      - "80:80"
EOF
else
  rm -f "$OVERRIDE_FILE"
fi
[ ! -f "$OVERRIDE_FILE" ] || chmod 644 "$OVERRIDE_FILE"

# ---------- 启动 ----------

offer_docker_proxy_and_retry_compose_pull() {
  local dropin_dir=/etc/systemd/system/docker.service.d
  local dropin_file=$dropin_dir/http-proxy.conf
  local proxies="" confirm=""
  [ "$non_interactive" -eq 0 ] || return 1
  can_retry_helper_via_local_proxy || return 1
  command -v python3 >/dev/null 2>&1 || return 1
  command -v systemctl >/dev/null 2>&1 || return 1
  [ ! -e "$dropin_file" ] && [ ! -L "$dropin_file" ] || return 1
  proxies=$(docker info --format '{{.HTTPProxy}}|{{.HTTPSProxy}}' 2>/dev/null || true)
  [ "$proxies" = "|" ] || return 1
  python3 -c 'import socket, sys
try:
  with socket.create_connection(("127.0.0.1", 7890), timeout=0.5):
    sys.exit(0)
except OSError:
  sys.exit(1)' </dev/null >/dev/null 2>&1 || return 1
  if ! exec 3</dev/tty 2>/dev/null; then
    return 1
  fi
  warn "镜像拉取失败，检测到本机代理 http://127.0.0.1:7890 可用但 Docker 守护进程未配置代理。"
  printf '是否写入 %s 并重启 Docker 服务后重试拉取？\n' "$dropin_file" >&2
  warn "重启 Docker 会短暂中断当前运行中的所有容器。"
  printf '确认配置 Docker 代理并重启重试？[y/N]：' >&2
  if ! IFS= read -r -u 3 confirm; then
    exec 3<&-
    return 1
  fi
  exec 3<&-
  case "$confirm" in
    y | Y) ;;
    *) return 1 ;;
  esac
  if [ -L "$dropin_dir" ] || { [ -e "$dropin_dir" ] && [ ! -d "$dropin_dir" ]; }; then
    warn "$dropin_dir 路径异常，未修改配置"
    return 1
  fi
  mkdir -p -m 0755 "$dropin_dir"
  cat >"$dropin_file" <<'PROXY_CONF'
[Service]
Environment="HTTP_PROXY=http://127.0.0.1:7890"
Environment="HTTPS_PROXY=http://127.0.0.1:7890"
Environment="NO_PROXY=localhost,127.0.0.1,::1,mirror.ccs.tencentyun.com,ccs.tencentyun.com,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16"
PROXY_CONF
  chmod 0644 "$dropin_file"
  systemctl daemon-reload
  systemctl restart docker
  docker compose pull
}

cd "$INSTALL_DIR"
log "[3/4] 拉取镜像并启动服务"
if ! docker compose pull; then
  offer_docker_proxy_and_retry_compose_pull || die "镜像拉取失败，请检查网络或用 --image 指定镜像来源后重试"
fi
docker compose up -d --remove-orphans || die "服务启动失败，请在 $INSTALL_DIR 执行 docker compose logs --tail 50 caddy relay 检查日志"

if [ "$https_port" = 443 ]; then
  public_url="https://$domain"
else
  public_url="https://$domain:$https_port"
fi

if [ -z "$cert_file" ] && [ "$is_upgrade" -eq 0 ]; then
  log "[4/4] 验证本机 HTTPS（首次需要签发证书，最多 ${HEALTH_TIMEOUT_S} 秒）"
else
  log "[4/4] 验证本机 HTTPS"
fi
healthy=0
deadline=$((SECONDS + HEALTH_TIMEOUT_S))
while [ $SECONDS -lt $deadline ]; do
  if curl -fsS --max-time 5 --connect-to "$domain:$https_port:127.0.0.1:$https_port" "https://$domain:$https_port/healthz" >/dev/null 2>&1; then
    healthy=1
    break
  fi
  sleep 3
done

echo
if [ "$healthy" -ne 1 ]; then
  warn "本机 HTTPS 在 ${HEALTH_TIMEOUT_S} 秒内未通过验证，服务器尚未就绪。"
  warn "查看日志：cd $INSTALL_DIR && docker compose logs --tail 50 caddy relay"
  if [ "$tls_mode" = files ]; then
    warn "请检查证书是否匹配访问地址、证书链是否完整，以及文件是否可读。"
  else
    warn "请检查证书签发日志、所需端口放行情况；使用域名时确认 DNS 指向此服务器。"
  fi
  exit 1
fi

log "服务器端已就绪（本机检查通过）；请在 Mac 上验证公网连接。"
if [ "$is_upgrade" -eq 1 ]; then
  echo "升级完成，已有 Mac 会自动重连；地址、端口或密钥有变化时，请在 Mac 更新配置。"
  echo "需要接入 Mac 时，请在 Mac 终端执行以下命令（包含密钥，请妥善保管）："
else
  echo "Mac 尚需接入：请在 Mac 终端执行以下命令（包含密钥，请妥善保管）："
fi
echo
printf '    cr relay add %s %s\n' "$public_url" "$secret"
echo
echo "然后在 Mac 上执行 cr relay status，确认连接状态。"
