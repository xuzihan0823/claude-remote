#!/usr/bin/env python3
"""Conservatively add Relay routes to one existing Docker Caddy site.

The CLI has no test switches. AutoProxy's dependencies and filesystem locations are
injectable so the node:test harness can exercise transactions without Docker.
"""
from __future__ import annotations

import argparse
import dataclasses
import fcntl
import hashlib
import ipaddress
import io
import json
import os
from pathlib import Path
import re
import secrets
import shlex
import shutil
import signal
import socket
import stat
import subprocess
import sys
import time
from typing import Callable, TextIO
import uuid

IMAGE = "ghcr.io/xuzihan0823/claude-remote-relay:latest"
BACKEND = "claude-remote-relay-backend"
OWNER_LABEL = "io.claude-remote.relay-auto-proxy.owner"
TXN_LABEL = "io.claude-remote.relay-auto-proxy.transaction"
OWNER = "v1"
CADDYFILE = "/etc/caddy/Caddyfile"
IMPORT = "/etc/caddy/sites/*.caddy"
FRAGMENT_NAME = "claude-remote-relay.caddy"
RESERVED = ("/agent", "/d/*", "/healthz")
BLOCK_BEGIN = "# BEGIN claude-remote-relay v1"
BLOCK_END = "# END claude-remote-relay v1"
HOST_CADDYFILE = Path("/etc/caddy/Caddyfile")
DOCKER_PROXY_DROPIN = Path("/etc/systemd/system/docker.service.d/http-proxy.conf")
LOCAL_PROXY_HOST = "127.0.0.1"
LOCAL_PROXY_PORT = 7890
DOCKER_NO_PROXY = "localhost,127.0.0.1,::1,mirror.ccs.tencentyun.com,ccs.tencentyun.com,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16"


class Unsupported(Exception):
    pass


class Failure(Exception):
    """A trusted safe message, plus private command stderr for injected runners."""

    def __init__(self, message: str, *, diagnostic: str | None = None):
        super().__init__(message)
        self.diagnostic = diagnostic


class CommandTimeout(Failure):
    """Raised when a bounded local command exceeds its timeout."""


class Cancelled(BaseException):
    def __init__(self, signum: int):
        self.signum = signum


class Runner:
    """Run bounded subprocesses; reap their whole process group before rollback."""

    def check_loopback_port(self, port: int) -> bool:
        try:
            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
                listener.bind(("127.0.0.1", port))
            return True
        except OSError:
            return False

    def check_local_proxy(self, port: int = LOCAL_PROXY_PORT) -> bool:
        try:
            with socket.create_connection((LOCAL_PROXY_HOST, port), timeout=0.5):
                return True
        except OSError:
            return False

    def _terminate_group(self, process: subprocess.Popen[str]) -> None:
        # A CLI parent may already have exited while children still hold pipes.
        # Always terminate the group, not just a still-running parent process.
        try:
            os.killpg(process.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        try:
            process.communicate(timeout=2)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            process.communicate(timeout=3)

    def run(self, argv: list[str], timeout: float = 30, input_text: str | None = None) -> str:
        try:
            process = subprocess.Popen(argv, stdin=subprocess.PIPE if input_text is not None else subprocess.DEVNULL,
                                       stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                                       start_new_session=True)
        except OSError as error:
            raise Failure("所需本机命令不可用") from error
        try:
            stdout, stderr = process.communicate(input_text, timeout=timeout)
            if process.returncode:
                # Keep stderr private for diagnostic Runner subclasses; never retain
                # stdout, echo raw diagnostics, or place them in the exception message.
                raise Failure("本机命令执行失败（诊断内容未输出，以保护配置与密钥）", diagnostic=stderr)
            return stdout
        except subprocess.TimeoutExpired as error:
            self._terminate_group(process)
            raise CommandTimeout("本机命令执行超时（已安全终止子进程）") from error
        except BaseException:
            self._terminate_group(process)
            raise


@dataclasses.dataclass(frozen=True)
class Snapshot:
    inode: int
    device: int
    mode: int
    digest: str
    uid: int
    gid: int


@dataclasses.dataclass
class Plan:
    caddy: dict | None
    network: dict | None
    root: Path
    sites: Path | None
    fragment: Path | None
    domain: str
    port: int
    connect_host: str
    url: str
    backend: dict | None
    secret: str | None
    snapshots: dict[Path, Snapshot]
    directory_entries: tuple[str, ...]
    metadata_digest: str | None
    network_digest: str | None
    backend_digest: str | None
    target_kind: str = "docker-fragment"
    caddy_config: str = CADDYFILE
    upstream: str = f"{BACKEND}:8790"
    managed_block_present: bool = False
    original_root_text: str | None = None
    single_file_mount: bool = False
    reuse_site: bool = False
    ip_tls: bool = False


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def metadata_digest(value: dict) -> str:
    # Exclude changing health counters, but include all effective runtime config.
    stable = {key: value.get(key) for key in ("Id", "Name", "Path", "Args", "Config", "HostConfig", "Mounts", "NetworkSettings")}
    # Inspect may enumerate mounts in arbitrary order. Preserve every mount field,
    # while treating the list as an unordered collection for identity comparison.
    if isinstance(stable["Mounts"], list):
        stable["Mounts"] = sorted(stable["Mounts"], key=lambda mount: json.dumps(mount, sort_keys=True))
    stable["running"] = value.get("State", {}).get("Running")
    return digest(json.dumps(stable, sort_keys=True).encode())


def fragment_text(name: str = BACKEND) -> str:
    return ("# Managed by claude-remote relay auto-proxy v1.\n"
            "@claude_remote_relay path /agent /d/* /healthz\n"
            "handle @claude_remote_relay {\n"
            f"    reverse_proxy {name}:8790 {{\n"
            "        flush_interval -1\n"
            "    }\n"
            "}\n")


def env_values(lines: list[str]) -> dict[str, str]:
    values: dict[str, str] = {}
    for line in lines:
        key, separator, value = line.partition("=")
        if not separator or key in values:
            raise Unsupported("环境配置不能唯一确定")
        values[key] = value
    return values


def is_ipv4_address(value: str) -> bool:
    if not re.fullmatch(r"[0-9.]+", value):
        return False
    try:
        return str(ipaddress.IPv4Address(value)) == value
    except ValueError:
        return False


def valid_domain(domain: str) -> bool:
    if re.fullmatch(r"[0-9.]+", domain):
        return is_ipv4_address(domain)
    return len(domain) <= 253 and "." in domain and all(
        re.fullmatch(r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?", label)
        for label in domain.split("."))


def managed_site_block(domain: str, upstream: str, *, ip_tls: bool = False) -> str:
    tls_block = (
        "    tls {\n"
        "        issuer acme {\n"
        "            profile shortlived\n"
        "            disable_tlsalpn_challenge\n"
        "        }\n"
        "    }\n"
        if ip_tls else ""
    )
    return (f"{BLOCK_BEGIN}\n"
            f"{domain} {{\n"
            f"{tls_block}"
            f"    reverse_proxy {upstream} {{\n"
            "        flush_interval -1\n"
            "    }\n"
            "}\n"
            f"{BLOCK_END}\n")


def managed_route_block(upstream: str, indent: str = "    ") -> str:
    return (f"{indent}{BLOCK_BEGIN}\n"
            f"{indent}@claude_remote_relay path /agent /d/* /healthz\n"
            f"{indent}handle @claude_remote_relay {{\n"
            f"{indent}    reverse_proxy {upstream} {{\n"
            f"{indent}        flush_interval -1\n"
            f"{indent}    }}\n"
            f"{indent}}}\n"
            f"{indent}{BLOCK_END}\n")


def inspect_managed_block(text: str, expected_block: str) -> bool:
    lines = text.splitlines(keepends=True)
    begins = [index for index, line in enumerate(lines) if line.strip() == BLOCK_BEGIN]
    ends = [index for index, line in enumerate(lines) if line.strip() == BLOCK_END]
    if not begins and not ends:
        return False
    if len(begins) != 1 or len(ends) != 1 or begins[0] >= ends[0]:
        raise Unsupported("已有 Caddyfile 中的 claude-remote-relay 托管块标记不完整，拒绝覆盖")
    existing = "".join(lines[begins[0]:ends[0] + 1])
    normalized_existing = "\n".join(line.strip() for line in existing.splitlines())
    normalized_expected = "\n".join(line.strip() for line in expected_block.splitlines())
    if normalized_existing != normalized_expected:
        raise Unsupported("已有 Caddyfile 已存在不同配置的 claude-remote-relay 托管块，拒绝覆盖")
    return True


def append_managed_block(text: str, block: str) -> str:
    if not text:
        return block
    if text.endswith("\n\n"):
        return text + block
    if text.endswith("\n"):
        return text + "\n" + block
    return text + "\n\n" + block


def top_level_block_spans(text: str) -> list[tuple[tuple[str, ...], int, int]]:
    lines = text.splitlines(keepends=True)
    spans: list[tuple[tuple[str, ...], int, int]] = []
    depth = 0
    current_header: tuple[str, ...] | None = None
    start_idx = 0
    for idx, line in enumerate(lines):
        try:
            words = shlex.split(line, comments=True, posix=True)
        except ValueError:
            return []
        if not words:
            continue
        if words == ["}"]:
            if depth == 0:
                return []
            depth -= 1
            if depth == 0 and current_header is not None:
                spans.append((current_header, start_idx, idx))
                current_header = None
            continue
        if words[-1] == "{":
            if depth == 0:
                current_header = tuple(words[:-1])
                start_idx = idx
            depth += 1
    if depth != 0:
        return []
    return spans


def strip_managed_lines(lines: list[str]) -> list[str]:
    begins = [idx for idx, line in enumerate(lines) if line.strip() == BLOCK_BEGIN]
    ends = [idx for idx, line in enumerate(lines) if line.strip() == BLOCK_END]
    if not begins and not ends:
        return lines
    if len(begins) != 1 or len(ends) != 1 or begins[0] >= ends[0]:
        raise Unsupported("已有 Caddyfile 中的 claude-remote-relay 托管块标记不完整，拒绝覆盖")
    return lines[:begins[0]] + lines[ends[0] + 1:]


def site_block_eligible(block_lines: list[str]) -> bool:
    if len(block_lines) < 2:
        return False
    inner = strip_managed_lines(block_lines[1:-1])
    try:
        nodes = parse_directives("".join(inner))
    except Unsupported:
        return False
    has_upstream = False
    for node in nodes:
        if not node.words:
            return False
        head = node.words[0]
        if head in ("import", "route", "redir", "respond", "rewrite", "handle", "handle_path") or head == "@claude_remote_relay":
            return False
        if head in ("reverse_proxy", "file_server"):
            has_upstream = True
    return has_upstream


def site_indent(block_lines: list[str]) -> str:
    for line in block_lines[1:-1]:
        stripped = line.lstrip(" \t")
        if stripped and not stripped.startswith("#"):
            prefix = line[:len(line) - len(stripped)]
            if prefix:
                return prefix
    return "    "


def host_matches_domain(host_pattern: str, domain: str) -> bool:
    pattern = host_pattern.lower().rstrip(".").split(".")
    labels = domain.lower().rstrip(".").split(".")
    return len(pattern) == len(labels) and all(part in ("*", label) for part, label in zip(pattern, labels))


def route_has_reserved_conflict(value: object, *, managed: bool) -> bool:
    if isinstance(value, list):
        return any(route_has_reserved_conflict(child, managed=managed) for child in value)
    if isinstance(value, dict):
        if "match" in value and isinstance(value["match"], list):
            for matcher in value["match"]:
                if not isinstance(matcher, dict):
                    return True
                extra = set(matcher) - {"host", "path"}
                if extra:
                    return True
                for path in matcher.get("path", []):
                    if managed and path in RESERVED:
                        continue
                    try:
                        checked_path(path)
                    except Unsupported:
                        return True
        return any(route_has_reserved_conflict(child, managed=managed) for child in value.values())
    return False


def adapted_site_route_safe(adapted: dict, domain: str, *, managed: bool) -> bool:
    for server in adapted.get("apps", {}).get("http", {}).get("servers", {}).values():
        for route in server.get("routes", []):
            matches = route.get("match", [])
            matched_hosts = [
                host
                for matcher in matches
                if isinstance(matcher, dict) and isinstance(matcher.get("host"), list)
                for host in matcher["host"]
                if isinstance(host, str)
            ]
            if any(host_matches_domain(host, domain) for host in matched_hosts):
                if route_has_reserved_conflict(route.get("handle", []), managed=managed):
                    return False
    return True


def find_reusable_sites(root_text: str, adapted: dict) -> list[str]:
    lines = root_text.splitlines(keepends=True)
    spans = top_level_block_spans(root_text)
    counts: dict[str, int] = {}
    for header, _start, _end in spans:
        if len(header) == 1:
            key = header[0].lower()
            counts[key] = counts.get(key, 0) + 1
    candidates: list[str] = []
    for header, start, end in spans:
        if len(header) != 1:
            continue
        host = header[0]
        if counts.get(host.lower(), 0) != 1 or not valid_domain(host) or is_ipv4_address(host):
            continue
        block_lines = lines[start:end + 1]
        try:
            managed = any(line.strip() == BLOCK_BEGIN for line in block_lines)
            if not site_block_eligible(block_lines):
                continue
        except Unsupported:
            continue
        if adapted_site_route_safe(adapted, host, managed=managed):
            candidates.append(host)
    return candidates


def inspect_site_managed_block(root_text: str, domain: str, upstream: str) -> tuple[bool, str]:
    lines = root_text.splitlines(keepends=True)
    matching = [
        (start, end)
        for header, start, end in top_level_block_spans(root_text)
        if len(header) == 1 and header[0].lower() == domain.lower()
    ]
    if len(matching) != 1:
        raise Unsupported(f"未能在 Caddyfile 中唯一定位站点 {domain}")
    start, end = matching[0]
    block_lines = lines[start:end + 1]
    if not site_block_eligible(block_lines):
        raise Unsupported(f"站点 {domain} 包含复杂路由或导入指令，不支持自动挂载")
    indent = site_indent(block_lines)
    expected_block = managed_route_block(upstream, indent)
    outside = "".join(lines[:start] + lines[end + 1:])
    if BLOCK_BEGIN in outside or BLOCK_END in outside:
        raise Unsupported("已有 Caddyfile 其他位置存在 claude-remote-relay 托管块，拒绝复用站点")
    present = inspect_managed_block("".join(block_lines), expected_block)
    return present, expected_block


def insert_site_managed_block(root_text: str, domain: str, block: str) -> str:
    lines = root_text.splitlines(keepends=True)
    matching = [
        (start, end)
        for header, start, end in top_level_block_spans(root_text)
        if len(header) == 1 and header[0].lower() == domain.lower()
    ]
    if len(matching) != 1:
        raise Failure(f"写入前未能唯一定位站点 {domain}")
    _start, end = matching[0]
    updated = lines[:end] + [block] + lines[end:]
    return "".join(updated)


def collect_adapted_hosts(value: object, hosts: set[str]) -> None:
    if isinstance(value, list):
        for child in value:
            collect_adapted_hosts(child, hosts)
    elif isinstance(value, dict):
        if "match" in value and isinstance(value["match"], list):
            for matcher in value["match"]:
                if isinstance(matcher, dict) and isinstance(matcher.get("host"), list):
                    for host in matcher["host"]:
                        if isinstance(host, str):
                            hosts.add(host.lower())
        for child in value.values():
            collect_adapted_hosts(child, hosts)


def adapted_host_conflicts(adapted: dict, domain: str) -> bool:
    hosts: set[str] = set()
    for server in adapted.get("apps", {}).get("http", {}).get("servers", {}).values():
        collect_adapted_hosts(server.get("routes", []), hosts)
    for host in hosts:
        # A Caddy host wildcard matches exactly one DNS label.
        if host_matches_domain(host, domain):
            return True
    return False


# This is deliberately a small supported grammar, not a general Caddyfile editor.
# Native Caddy adapt/validate remains authoritative for syntax and provisioning.
@dataclasses.dataclass
class Directive:
    words: tuple[str, ...]
    children: list[Directive] | None = None


def parse_directives(text: str) -> list[Directive]:
    root: list[Directive] = []
    stack = [root]
    for line in text.splitlines():
        try:
            words = shlex.split(line, comments=True, posix=True)
        except ValueError as error:
            raise Unsupported("Caddy 配置包含无法安全识别的语法") from error
        if not words:
            continue
        if words == ["}"]:
            if len(stack) == 1:
                raise Unsupported("Caddy 配置块不完整")
            stack.pop()
            continue
        opening = words[-1] == "{"
        header = words[:-1] if opening else words
        if any("{" in word or "}" in word for word in header if not re.fullmatch(r"(?:tls-)?\{\$[A-Z_]+(?::[a-z]+)?\}", word)):
            raise Unsupported("Caddy 配置包含未知块或占位符")
        node = Directive(tuple(header), [] if opening else None)
        stack[-1].append(node)
        if opening:
            stack.append(node.children)
    if len(stack) != 1:
        raise Unsupported("Caddy 配置块不完整")
    return root


def canonical(nodes: list[Directive]) -> tuple:
    return tuple((node.words, canonical(node.children) if node.children is not None else None) for node in nodes)


def pure_404(node: Directive) -> bool:
    return node.children is None and len(node.words) in (2, 3) and node.words[0] == "respond" and node.words[-1] == "404"


def checked_path(path: str) -> str:
    if not re.fullmatch(r"/[A-Za-z0-9_./-]*\*?", path) or ".." in path.split("/"):
        raise Unsupported("现有路径使用不支持的 matcher")
    for protected in RESERVED:
        left, right = path.removesuffix("*"), protected.removesuffix("*")
        if path == protected or (path.endswith("*") and right.startswith(left)) or (protected.endswith("*") and left.startswith(right)):
            raise Unsupported("现有路径与 /agent、/d/* 或 /healthz 冲突")
    return path


def check_business(nodes: list[Directive]) -> None:
    matchers: dict[str, list[str]] = {}
    for node in nodes:
        if node.words and node.words[0].startswith("@"):
            name = node.words[0]
            if name in matchers or not re.fullmatch(r"@[A-Za-z_][A-Za-z0-9_]*", name):
                raise Unsupported("现有命名 matcher 不明确")
            if node.children is None and len(node.words) >= 3 and node.words[1] == "path":
                paths = list(node.words[2:])
            elif len(node.words) == 1 and node.children is not None and len(node.children) == 1 and node.children[0].children is None and node.children[0].words[:1] == ("path",):
                paths = list(node.children[0].words[1:])
            else:
                raise Unsupported("现有命名 matcher 含未知条件")
            if not paths:
                raise Unsupported("现有路径 matcher 为空")
            matchers[name] = [checked_path(path) for path in paths]
    used: set[str] = set()
    for node in nodes:
        if node.words and node.words[0].startswith("@"):
            continue
        if pure_404(node):
            continue
        if not node.words or node.words[0] not in ("handle", "handle_path") or node.children is None or len(node.words) > 2:
            raise Unsupported("业务片段含未知路由、重写或指令")
        if len(node.words) == 1:
            if node.words[0] != "handle" or len(node.children) != 1 or not pure_404(node.children[0]):
                raise Unsupported("无路径的业务路由不是纯 404 fallback")
            continue
        selector = node.words[1]
        if selector.startswith("@"):
            if selector not in matchers or node.words[0] != "handle":
                raise Unsupported("业务路由引用未知 matcher")
            used.add(selector)
        else:
            checked_path(selector)
        if len(node.children) != 1:
            raise Unsupported("业务 handler 结构不支持")
        handler = node.children[0]
        if handler.children is None and handler.words[:1] == ("respond",) and len(handler.words) in (2, 3):
            continue
        redirect = handler.words[1:]
        if redirect[:1] == ("*",):
            redirect = redirect[1:]
        if (handler.children is None and handler.words[:1] == ("redir",) and len(redirect) == 2
                and re.fullmatch(r"/[A-Za-z0-9_./-]*", redirect[0])
                and not redirect[0].startswith("//") and ".." not in redirect[0].split("/")
                and redirect[1] in ("301", "302", "303", "307", "308")):
            continue
        if handler.words[:1] != ("reverse_proxy",) or len(handler.words) != 2 or not re.fullmatch(r"[A-Za-z0-9_.-]+:[0-9]{1,5}", handler.words[1]):
            raise Unsupported("业务 handler 不是可识别的单一 upstream")
        if handler.children is not None and canonical(handler.children) != canonical(parse_directives("flush_interval -1\n")):
            raise Unsupported("业务 upstream 含未知设置")
    if used != set(matchers):
        raise Unsupported("现有 matcher 未被唯一支持的业务路由使用")


TLS_SNIPPETS = {
    "(tls-acme)": "",
    "(tls-ip)": "tls {\n issuer acme {\n profile shortlived\n disable_tlsalpn_challenge\n }\n}\n",
    "(tls-files)": "tls /certs/fullchain.pem /certs/privkey.pem\n",
}


def check_root(text: str) -> None:
    nodes = parse_directives(text)
    sites = [node for node in nodes if node.words == ("{$RELAY_DOMAIN}",) and node.children is not None]
    if len(sites) != 1:
        raise Unsupported("根 Caddyfile 不是唯一 {$RELAY_DOMAIN} 站点")
    snippets: set[str] = set()
    for node in nodes:
        if node is sites[0]:
            continue
        if node.words == () and node.children is not None and canonical(node.children) == canonical(parse_directives("default_sni {$RELAY_DOMAIN}\n")):
            continue
        if len(node.words) == 1 and node.words[0] in TLS_SNIPPETS and node.children is not None:
            if node.words[0] in snippets or canonical(node.children) != canonical(parse_directives(TLS_SNIPPETS[node.words[0]])):
                raise Unsupported("TLS snippet 不匹配标准模板")
            snippets.add(node.words[0])
            continue
        raise Unsupported("根 Caddyfile 含未知站点、全局设置或 snippet")
    imports = 0
    for node in sites[0].children:
        if node.words == ("import", IMPORT) and node.children is None:
            imports += 1
        elif node.words in (("import", "tls-{$RELAY_TLS_MODE:acme}"), ("tls", "/certs/fullchain.pem", "/certs/privkey.pem")) and node.children is None:
            if node.words[0] == "import" and snippets != set(TLS_SNIPPETS):
                raise Unsupported("TLS import 缺少标准 snippets")
        elif pure_404(node):
            pass
        elif node.words == ("handle",) and node.children is not None and len(node.children) == 1 and pure_404(node.children[0]):
            pass
        else:
            raise Unsupported("根站点含未知路由或 import")
    if imports != 1:
        raise Unsupported("根站点需要唯一 import /etc/caddy/sites/*.caddy")


def open_control_tty() -> TextIO:
    # Like getpass: BufferedRandom (open(..., 'r+')) requires a seekable stream,
    # while terminals are not seekable. Own and close the raw descriptor explicitly.
    fd = os.open("/dev/tty", os.O_RDWR | os.O_NOCTTY)
    try:
        raw = io.FileIO(fd, "w+", closefd=True)
    except BaseException:
        os.close(fd)
        raise
    try:
        return io.TextIOWrapper(raw, encoding="utf-8", write_through=True)
    except BaseException:
        raw.close()
        raise


class AutoProxy:
    def __init__(self, legacy_dir: Path | str, *, runner: Runner | None = None,
                 backend_dir: Path = Path("/opt/claude-remote-relay-backend"),
                 backup_root: Path = Path("/var/backups/claude-remote-relay"),
                 backend_name: str = BACKEND, local_port: int = 8790,
                 safety_root: Path = Path("/"),
                 tty_factory: Callable[[], TextIO] | None = None,
                 output: TextIO | None = None, health_timeout: float = 45,
                 mode: str = "legacy", requested_domain: str | None = None,
                 host_caddyfile: Path = HOST_CADDYFILE,
                 caddy_bin: str | None = None,
                 reuse_site: bool = False,
                 docker_proxy_dropin: Path = DOCKER_PROXY_DROPIN):
        self.legacy_dir = Path(legacy_dir)
        self.runner = runner or Runner()
        self.backend_dir = backend_dir
        self.env_file = backend_dir / "relay.env"
        self.backup_root = backup_root
        self.backend_name = backend_name
        self.local_port = local_port
        self.safety_root = safety_root
        self.tty_factory = tty_factory or open_control_tty
        self.output = output or sys.stdout
        self.health_timeout = health_timeout
        self.mode = mode
        self.requested_domain = (requested_domain or "").strip() or None
        self.host_caddyfile = Path(host_caddyfile)
        self.caddy_bin = caddy_bin
        self.reuse_site = reuse_site
        self.docker_proxy_dropin = Path(docker_proxy_dropin)
        if mode not in ("legacy", "auto"):
            raise ValueError("invalid mode")
        if not re.fullmatch(r"[a-z0-9][a-z0-9_.-]{0,62}", backend_name) or not 1 <= local_port <= 65535:
            raise ValueError("invalid backend settings")
        self.fragment_content = fragment_text(backend_name)
        self.plan: Plan | None = None
        self.lock_fd: int | None = None
        self.transaction: str | None = None
        self.backup: Path | None = None
        self.created_files: dict[Path, tuple[int, str | None]] = {}
        self.created_dirs: list[Path] = []
        self.backend_attempted = False
        self.created_backend_id: str | None = None
        self.attachment_attempted = False
        self.fragment_written = False
        self.root_modified = False
        self.replaced_root_snapshot: Snapshot | None = None
        self.pull_proxy_recoverable = False
        self._docker_proxy_retried = False
        self._auto_confirmed = False
        self.stage = "只读检测"

    def _reset_transaction_state(self) -> None:
        self.plan = None
        if self.lock_fd is not None:
            os.close(self.lock_fd)
            self.lock_fd = None
        self.transaction = None
        self.backup = None
        self.created_files = {}
        self.created_dirs = []
        self.backend_attempted = False
        self.created_backend_id = None
        self.attachment_attempted = False
        self.fragment_written = False
        self.root_modified = False
        self.replaced_root_snapshot = None
        self.pull_proxy_recoverable = False
        self.stage = "只读检测"

    def say(self, message: str) -> None:
        print(message, file=self.output, flush=True)

    def safe(self, path: Path, *, missing: bool = False, directory: bool = False) -> None:
        if any(ord(character) < 32 or ord(character) == 127 for character in str(path)) or not path.is_absolute() or path.resolve() != path or not path.is_relative_to(self.safety_root):
            raise Unsupported("配置路径不是预期绝对路径，或包含符号链接")
        current = path
        first = True
        while True:
            try:
                info = current.lstat()
            except FileNotFoundError:
                if not missing:
                    raise Unsupported("所需配置路径不存在")
            else:
                if info.st_uid != os.geteuid() or info.st_mode & 0o022:
                    raise Unsupported("配置或目录不归当前 UID 所有，或允许其他用户写入")
                if stat.S_ISLNK(info.st_mode) or not (stat.S_ISDIR(info.st_mode) or (first and not directory and stat.S_ISREG(info.st_mode) and info.st_nlink == 1)):
                    raise Unsupported("配置路径包含危险链接或非普通文件")
            if current == self.safety_root:
                break
            if current.parent == current:
                raise Unsupported("配置路径越过安全根目录")
            current = current.parent
            first = False

    def read_snapshot(self, path: Path) -> tuple[str, Snapshot]:
        self.safe(path)
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o022 or info.st_nlink != 1:
                raise Unsupported("配置文件不能安全读取")
            with os.fdopen(fd, "rb", closefd=False) as stream:
                data = stream.read(1024 * 1024 + 1)
            if len(data) > 1024 * 1024:
                raise Unsupported("配置文件超过支持大小")
            try:
                text = data.decode("utf-8")
            except UnicodeDecodeError as error:
                raise Unsupported("配置文件不是可识别的 UTF-8 文本") from error
            return text, Snapshot(info.st_ino, info.st_dev, stat.S_IMODE(info.st_mode), digest(data),
                                  info.st_uid, info.st_gid)
        finally:
            os.close(fd)

    def docker_json(self, args: list[str]) -> list[dict]:
        try:
            value = json.loads(self.runner.run(["docker", *args]))
        except (ValueError, TypeError) as error:
            raise Unsupported("Docker 元数据无法解析") from error
        if not isinstance(value, list) or any(not isinstance(item, dict) for item in value):
            raise Unsupported("Docker 元数据结构不支持")
        return value

    def inspect(self, identifier: str) -> dict:
        values = self.docker_json(["container", "inspect", identifier])
        if len(values) != 1 or not re.fullmatch(r"[a-f0-9]{64}", values[0].get("Id", "")):
            raise Unsupported("Docker 容器身份不明确")
        return values[0]

    def backend_now(self) -> dict | None:
        ids = self.runner.run(["docker", "container", "ls", "-a", "--filter", f"name=^/{self.backend_name}$", "--format", "{{.ID}}" ]).split()
        if not ids:
            return None
        if len(ids) != 1 or not re.fullmatch(r"[a-f0-9]{12,64}", ids[0]):
            raise Unsupported("同名后端容器不能唯一识别")
        value = self.inspect(ids[0])
        if value.get("Name") != "/" + self.backend_name:
            raise Unsupported("后端名称不匹配")
        return value

    def check_backend(self, backend: dict | None, snapshots: dict[Path, Snapshot]) -> str | None:
        present = self.backend_dir.exists() or self.backend_dir.is_symlink()
        if not present and backend is None:
            self.safe(self.backend_dir, missing=True, directory=True)
            return None
        if not present or backend is None:
            raise Unsupported("后端目录或同名容器已存在，无法安全配对复用")
        self.safe(self.backend_dir, directory=True)
        if stat.S_IMODE(self.backend_dir.stat().st_mode) != 0o700 or sorted(path.name for path in self.backend_dir.iterdir()) != ["relay.env"]:
            raise Unsupported("已有后端目录不是已知私有布局")
        text, snapshots[self.env_file] = self.read_snapshot(self.env_file)
        if snapshots[self.env_file].mode != 0o600:
            raise Unsupported("已有密钥文件权限不是 0600")
        values = env_values(text.splitlines())
        secret = values.get("RELAY_SECRET", "")
        if (set(values) not in ({"RELAY_SECRET"}, {"RELAY_SECRET", "RELAY_HOST", "RELAY_PORT"})
                or not re.fullmatch(r"[a-f0-9]{64}", secret)
                or values.get("RELAY_HOST", "0.0.0.0") != "0.0.0.0" or values.get("RELAY_PORT", "8790") != "8790"):
            raise Unsupported("已有后端环境文件不是已知格式")
        config = backend.get("Config", {})
        actual_env = env_values(config.get("Env", []))
        labels = config.get("Labels") or {}
        bindings = backend.get("HostConfig", {}).get("PortBindings")
        expected_bindings = {"8790/tcp": [{"HostIp": "127.0.0.1", "HostPort": str(self.local_port)}]}
        command_ok = ((backend.get("Path") in ("node", "/usr/local/bin/node") and backend.get("Args") == ["dist/relay.mjs"])
                      or (backend.get("Path") == "docker-entrypoint.sh" and backend.get("Args") == ["node", "dist/relay.mjs"]))
        if (config.get("Image") != IMAGE or not command_ok
                or config.get("Cmd") != ["node", "dist/relay.mjs"]
                or config.get("Entrypoint") not in (None, [], ["docker-entrypoint.sh"])
                or not backend.get("State", {}).get("Running") or backend.get("Mounts")
                or backend.get("HostConfig", {}).get("Privileged", False) or bindings != expected_bindings
                or any(actual_env.get(key) != value for key, value in {"RELAY_SECRET": secret, "RELAY_HOST": "0.0.0.0", "RELAY_PORT": "8790"}.items())
                or any(key.startswith("RELAY_") and key not in {"RELAY_SECRET", "RELAY_HOST", "RELAY_PORT"} for key in actual_env)
                or labels.get(OWNER_LABEL) not in (None, OWNER)
                or (labels.get(OWNER_LABEL) == OWNER and not labels.get(TXN_LABEL))
                or (labels.get(OWNER_LABEL) is None and labels.get(TXN_LABEL) is not None)):
            raise Unsupported("同名后端不匹配已知镜像、密钥、命令、标签或回环端口，拒绝覆盖")
        return secret

    def resolved_caddy_bin(self) -> str:
        binary = self.caddy_bin or shutil.which("caddy")
        if not binary:
            raise Unsupported("未找到宿主机 caddy 可执行文件")
        return binary

    def ensure_local_docker(self) -> None:
        docker_host = os.environ.get("DOCKER_HOST", "")
        if docker_host and not docker_host.startswith("unix://"):
            raise Unsupported("只支持本机 Unix socket Docker")
        contexts = self.docker_json(["context", "inspect"])
        if len(contexts) != 1 or not contexts[0].get("Endpoints", {}).get("docker", {}).get("Host", "").startswith("unix://"):
            raise Unsupported("当前 Docker context 不是本机 Unix socket")

    def extract_caddy_config_path(self, caddy: dict) -> str:
        args = caddy.get("Args") or []
        if caddy.get("Path") not in ("caddy", "/usr/bin/caddy"):
            raise Unsupported("Caddy 启动命令或 adapter 不受支持")
        if len(args) in (3, 5) and args[0] == "run" and args[1] == "--config":
            if len(args) == 5 and (args[3] != "--adapter" or args[4] != "caddyfile"):
                raise Unsupported("Caddy 启动命令或 adapter 不受支持")
            config_path = args[2]
            if (not config_path.startswith("/") or ".." in config_path.split("/")
                    or any(ord(character) < 32 or ord(character) == 127 for character in config_path)):
                raise Unsupported("Caddy 配置文件路径无效")
            return config_path
        raise Unsupported("Caddy 启动命令或 adapter 不受支持")

    def is_caddy_container(self, container: dict) -> bool:
        if not container.get("State", {}).get("Running"):
            return False
        if container.get("Path") in ("caddy", "/usr/bin/caddy"):
            return True
        image = str(container.get("Config", {}).get("Image") or "")
        return bool(re.search(r"(?:^|/)caddy(?:[:@]|$)", image))

    def resolve_docker_https_port(self, caddy: dict) -> tuple[int, str]:
        if caddy.get("HostConfig", {}).get("NetworkMode") == "host":
            return 443, "127.0.0.1"
        bindings = caddy.get("NetworkSettings", {}).get("Ports", {}).get("443/tcp") or []
        ports = {binding.get("HostPort", "") for binding in bindings}
        ipv4 = [binding.get("HostIp", "") for binding in bindings if binding.get("HostIp") != "::"]
        if len(ports) != 1 or not next(iter(ports), "").isdigit() or not ipv4:
            raise Unsupported("无法唯一确定 Caddy 443/tcp 的宿主机端口映射")
        port = int(next(iter(ports)))
        if not 1 <= port <= 65535 or len(set(ipv4)) != 1:
            raise Unsupported("Caddy HTTPS 端口映射不明确")
        binding_ip = ipv4[0]
        if binding_ip in ("", "0.0.0.0"):
            return port, "127.0.0.1"
        try:
            address = ipaddress.IPv4Address(binding_ip)
        except ValueError as error:
            raise Unsupported("不支持的 Caddy 监听地址") from error
        if address.is_loopback or address.is_unspecified:
            raise Unsupported("现有 Caddy 只绑定本地回环，无法确定外部入口")
        return port, str(address)

    def resolve_docker_bridge_network(self, caddy: dict) -> dict:
        networks = caddy.get("NetworkSettings", {}).get("Networks", {})
        candidates = []
        for name, attachment in networks.items():
            values = self.docker_json(["network", "inspect", attachment.get("NetworkID", name)])
            if len(values) != 1:
                raise Unsupported("Docker 网络身份不明确")
            network = values[0]
            if network.get("Name") != name or network.get("Id") != attachment.get("NetworkID"):
                raise Unsupported("Docker 网络在检测时变化")
            if (network.get("Driver") == "bridge" and name not in ("bridge", "host", "none")
                    and network.get("Scope") == "local" and not network.get("Internal") and not network.get("Ingress")):
                candidates.append(network)
        if len(candidates) != 1:
            raise Unsupported("无法唯一确定可用的用户自定义 bridge 网络")
        return candidates[0]

    def acquire_lock(self, path: Path, *, directory: bool = False) -> None:
        if self.lock_fd is not None:
            os.close(self.lock_fd)
            self.lock_fd = None
        flags = os.O_RDONLY | os.O_NOFOLLOW | (os.O_DIRECTORY if directory else 0)
        self.lock_fd = os.open(path, flags)
        try:
            fcntl.flock(self.lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            os.close(self.lock_fd)
            self.lock_fd = None
            raise Unsupported("Caddy 配置正由另一个接入事务使用") from error

    def check_network_alias_collision(self, network: dict, backend: dict | None) -> None:
        for identifier in network.get("Containers", {}):
            attached = backend if backend is not None and backend["Id"] == identifier else self.inspect(identifier)
            if backend is not None and attached["Id"] == backend["Id"]:
                continue
            aliases = attached.get("NetworkSettings", {}).get("Networks", {}).get(network["Name"], {}).get("Aliases") or []
            if attached.get("Name") == "/" + self.backend_name or self.backend_name in aliases:
                raise Unsupported("现有网络已包含同名 upstream alias")

    def build_docker_fragment_plan(self, caddy: dict) -> Plan:
        accepted_args = (["run", "--config", CADDYFILE, "--adapter", "caddyfile"], ["run", "--config", CADDYFILE])
        if caddy.get("Path") not in ("caddy", "/usr/bin/caddy") or caddy.get("Args") not in accepted_args:
            raise Unsupported("Caddy 启动命令或 adapter 不受支持")
        mounts = caddy.get("Mounts", [])
        root_mounts = [mount for mount in mounts if mount.get("Destination") == CADDYFILE]
        site_mounts = [mount for mount in mounts if mount.get("Destination") == "/etc/caddy/sites"]
        if len(root_mounts) != 1 or len(site_mounts) != 1 or any(mount.get("Type") != "bind" for mount in root_mounts + site_mounts):
            raise Unsupported("实际 root Caddyfile 和 sites 目录必须使用唯一 bind mount")
        for mount in mounts:
            destination = mount.get("Destination", "")
            if mount not in root_mounts + site_mounts and (destination.startswith("/etc/caddy/") or destination in ("/", "/etc", "/etc/caddy")):
                raise Unsupported("额外挂载遮蔽 Caddy 配置入口")
        root, sites = Path(root_mounts[0]["Source"]), Path(site_mounts[0]["Source"])
        self.safe(root)
        self.safe(sites, directory=True)
        fragment = sites / FRAGMENT_NAME
        self.acquire_lock(root)
        snapshots: dict[Path, Snapshot] = {}
        text, snapshots[root] = self.read_snapshot(root)
        check_root(text)
        entries = tuple(sorted(path.name for path in sites.iterdir()))
        business: list[Directive] = []
        for name in entries:
            path = sites / name
            self.safe(path)
            # Unknown files are refused rather than assuming a future import ignores them.
            if not name.endswith(".caddy"):
                raise Unsupported("sites 目录包含未知文件或子目录")
            text, snapshots[path] = self.read_snapshot(path)
            if path == fragment:
                if text != self.fragment_content:
                    raise Unsupported("同名 Relay 片段已存在且不属于本功能，拒绝覆盖")
            else:
                business.extend(parse_directives(text))
        check_business(business)
        env = env_values(caddy.get("Config", {}).get("Env", []))
        domain = env.get("RELAY_DOMAIN", "")
        if not valid_domain(domain):
            raise Unsupported("无法从运行中 Caddy 的 RELAY_DOMAIN 确定 HTTPS 地址")
        port, connect_host = self.resolve_docker_https_port(caddy)
        network = self.resolve_docker_bridge_network(caddy)
        backend = self.backend_now()
        secret = self.check_backend(backend, snapshots)
        if backend is None and not self.runner.check_loopback_port(self.local_port):
            raise Unsupported(f"本机回环端口 127.0.0.1:{self.local_port} 不可用")
        if fragment in snapshots and backend is None:
            raise Unsupported("已有托管片段缺少匹配后端，拒绝替换")
        self.check_network_alias_collision(network, backend)
        try:
            adapted = json.loads(self.runner.run(["docker", "exec", caddy["Id"], "caddy", "adapt", "--config", CADDYFILE, "--adapter", "caddyfile"]))
        except ValueError as error:
            raise Unsupported("Caddy adapt 没有返回有效配置") from error
        servers = adapted.get("apps", {}).get("http", {}).get("servers", {})
        if len(servers) != 1:
            raise Unsupported("Caddy adapt 后不是单一 HTTP 站点服务")
        # TLS connection policies also have a `match` field (SNI), but those
        # are not HTTP request matchers. Audit only each HTTP server's routes.
        for server in servers.values():
            self.audit_adapted(server.get("routes", []), domain, fragment in snapshots)
        return Plan(caddy, network, root, sites, fragment, domain, port, connect_host,
                    "https://" + domain + (f":{port}" if port != 443 else ""), backend, secret,
                    snapshots, entries, metadata_digest(caddy), digest(json.dumps(network, sort_keys=True).encode()),
                    metadata_digest(backend) if backend else None,
                    target_kind="docker-fragment", caddy_config=CADDYFILE, upstream=f"{self.backend_name}:8790")

    def docker_owns_http_port(self, caddy: dict) -> bool:
        if caddy.get("HostConfig", {}).get("NetworkMode") == "host":
            return True
        bindings = caddy.get("NetworkSettings", {}).get("Ports", {}).get("80/tcp") or []
        return any(
            binding.get("HostPort") == "80" and binding.get("HostIp", "") in ("", "0.0.0.0", "::")
            for binding in bindings
        )

    def resolve_docker_root_caddyfile(self, caddy: dict, caddy_config: str) -> tuple[Path, bool]:
        mounts = caddy.get("Mounts", [])
        config_path = Path(caddy_config)
        parent_dest = str(config_path.parent)
        exact_mounts = [mount for mount in mounts if mount.get("Destination") == caddy_config]
        parent_mounts = [mount for mount in mounts if mount.get("Destination") == parent_dest]
        for mount in mounts:
            if mount.get("Destination", "").startswith(caddy_config + "/"):
                raise Unsupported("额外挂载遮蔽 Caddyfile 入口")
        if exact_mounts:
            if len(exact_mounts) != 1 or exact_mounts[0].get("Type") != "bind":
                raise Unsupported("无法唯一确定 Docker Caddy 的宿主机 Caddyfile bind mount")
            root = Path(exact_mounts[0]["Source"])
            self.safe(root)
            return root, True
        if len(parent_mounts) != 1 or parent_mounts[0].get("Type") != "bind":
            raise Unsupported("无法唯一确定 Docker Caddy 的宿主机 Caddyfile bind mount")
        selected = parent_mounts[0]
        root = Path(selected["Source"]) / config_path.name
        self.safe(root)
        return root, False

    def _build_site_plan(self, *, caddy: dict | None, network: dict | None, root: Path,
                         port: int, connect_host: str, caddy_config: str,
                         upstream: str, adapted: dict, root_text: str,
                         snapshots: dict[Path, Snapshot], target_kind: str,
                         single_file_mount: bool, http_80_owned: bool) -> Plan:
        domain = self.requested_domain or ""
        if not domain or not valid_domain(domain):
            prefix = "向已有 Docker Caddy 新增独立站点" if caddy is not None else "自动接入宿主机 Caddy "
            raise Unsupported(f"{prefix}需要指定有效域名或 IPv4（例如 relay.example.com）")
        backend = self.backend_now()
        secret = self.check_backend(backend, snapshots)
        if backend is None and not self.runner.check_loopback_port(self.local_port):
            raise Unsupported(f"本机回环端口 127.0.0.1:{self.local_port} 不可用")
        if network is not None:
            self.check_network_alias_collision(network, backend)
        ip_tls = False
        if self.reuse_site:
            if is_ipv4_address(domain):
                raise Unsupported("复用已有站点需要指定域名，不能直接使用 IPv4")
            reusable = find_reusable_sites(root_text, adapted)
            if not any(item.lower() == domain.lower() for item in reusable):
                raise Unsupported(f"已有 Caddy 站点 {domain} 含不支持的路由或可能与 /agent、/d/*、/healthz 冲突，无法自动复用")
            canonical_domain = next(item for item in reusable if item.lower() == domain.lower())
            domain = canonical_domain
            managed_present, _expected = inspect_site_managed_block(root_text, domain, upstream)
        else:
            if is_ipv4_address(domain):
                if not http_80_owned:
                    raise Unsupported("向已有 Caddy 添加 IP 证书站点需要该 Caddy 占用 80 端口；请指定独立域名")
                ip_tls = True
            expected_block = managed_site_block(domain, upstream, ip_tls=ip_tls)
            managed_present = inspect_managed_block(root_text, expected_block)
            if not managed_present and adapted_host_conflicts(adapted, domain):
                if ip_tls:
                    raise Unsupported(f"已有 Caddy 已占用 {domain} 入口，无法自动签发 IP 证书；请改用独立子域名或复用已有 HTTPS 站点")
                scope = "Docker Caddy" if caddy is not None else "宿主机 Caddy"
                raise Unsupported(f"已有 {scope} 已配置站点 {domain}；请改用独立子域名（例如 relay.{domain}）或选择复用已有站点")
        if managed_present and backend is None:
            raise Unsupported("已有托管配置块缺少匹配后端，拒绝替换")
        return Plan(caddy, network, root, None, None, domain, port, connect_host,
                    "https://" + domain + (f":{port}" if port != 443 else ""), backend, secret,
                    snapshots, (), metadata_digest(caddy) if caddy is not None else None,
                    digest(json.dumps(network, sort_keys=True).encode()) if network is not None else None,
                    metadata_digest(backend) if backend else None,
                    target_kind=target_kind, caddy_config=caddy_config, upstream=upstream,
                    managed_block_present=managed_present, original_root_text=root_text,
                    single_file_mount=single_file_mount, reuse_site=self.reuse_site, ip_tls=ip_tls)

    def build_docker_site_plan(self, caddy: dict) -> Plan:
        caddy_config = self.extract_caddy_config_path(caddy)
        root, single_file_mount = self.resolve_docker_root_caddyfile(caddy, caddy_config)
        self.acquire_lock(root.parent, directory=True)
        snapshots: dict[Path, Snapshot] = {}
        root_text, snapshots[root] = self.read_snapshot(root)
        port, connect_host = self.resolve_docker_https_port(caddy)
        host_net = caddy.get("HostConfig", {}).get("NetworkMode") == "host"
        network = None if host_net else self.resolve_docker_bridge_network(caddy)
        upstream = f"127.0.0.1:{self.local_port}" if host_net else f"{self.backend_name}:8790"
        try:
            adapted = json.loads(self.runner.run(["docker", "exec", caddy["Id"], "caddy", "adapt", "--config", caddy_config, "--adapter", "caddyfile"]))
        except ValueError as error:
            raise Unsupported("Caddy adapt 没有返回有效配置") from error
        return self._build_site_plan(
            caddy=caddy, network=network, root=root, port=port, connect_host=connect_host,
            caddy_config=caddy_config, upstream=upstream, adapted=adapted, root_text=root_text,
            snapshots=snapshots, target_kind="docker-site", single_file_mount=single_file_mount,
            http_80_owned=self.docker_owns_http_port(caddy),
        )

    def discover_host_caddy(self) -> Plan:
        caddy_bin = self.resolved_caddy_bin()
        try:
            state = self.runner.run(["systemctl", "is-active", "caddy"], timeout=10).strip()
        except Failure as error:
            raise Unsupported("未检测到运行中的宿主机 systemd Caddy 服务") from error
        if state != "active":
            raise Unsupported("宿主机 caddy.service 未处于运行状态")
        root = self.host_caddyfile
        self.safe(root)
        self.acquire_lock(root.parent, directory=True)
        snapshots: dict[Path, Snapshot] = {}
        root_text, snapshots[root] = self.read_snapshot(root)
        upstream = f"127.0.0.1:{self.local_port}"
        try:
            adapted = json.loads(self.runner.run([caddy_bin, "adapt", "--config", str(root), "--adapter", "caddyfile"], timeout=20))
        except ValueError as error:
            raise Unsupported("宿主机 Caddy adapt 没有返回有效配置") from error
        return self._build_site_plan(
            caddy=None, network=None, root=root, port=443, connect_host="127.0.0.1",
            caddy_config=str(root), upstream=upstream, adapted=adapted, root_text=root_text,
            snapshots=snapshots, target_kind="host-site", single_file_mount=False,
            http_80_owned=True,
        )

    def list_reusable_sites(self) -> list[str]:
        self.safe(self.backup_root, missing=True, directory=True)
        self.ensure_local_docker()
        raw_ids = self.runner.run(["docker", "ps", "--format", "{{.ID}}"]).split()
        caddy_containers: list[dict] = []
        for identifier in raw_ids:
            if not re.fullmatch(r"[a-f0-9]{12,64}", identifier):
                continue
            container = self.inspect(identifier)
            if self.is_caddy_container(container):
                caddy_containers.append(container)
        if len(caddy_containers) > 1:
            raise Unsupported("检测到多个运行中的 Docker Caddy 容器，不能自动选择")
        if len(caddy_containers) == 1:
            caddy = caddy_containers[0]
            caddy_config = self.extract_caddy_config_path(caddy)
            root, _single = self.resolve_docker_root_caddyfile(caddy, caddy_config)
            self.acquire_lock(root.parent, directory=True)
            root_text, _snap = self.read_snapshot(root)
            try:
                adapted = json.loads(self.runner.run(["docker", "exec", caddy["Id"], "caddy", "adapt", "--config", caddy_config, "--adapter", "caddyfile"]))
            except ValueError as error:
                raise Unsupported("Caddy adapt 没有返回有效配置") from error
            return find_reusable_sites(root_text, adapted)
        caddy_bin = self.resolved_caddy_bin()
        try:
            state = self.runner.run(["systemctl", "is-active", "caddy"], timeout=10).strip()
        except Failure as error:
            raise Unsupported("未检测到运行中的宿主机 systemd Caddy 服务") from error
        if state != "active":
            raise Unsupported("宿主机 caddy.service 未处于运行状态")
        root = self.host_caddyfile
        self.safe(root)
        self.acquire_lock(root.parent, directory=True)
        root_text, _snap = self.read_snapshot(root)
        try:
            adapted = json.loads(self.runner.run([caddy_bin, "adapt", "--config", str(root), "--adapter", "caddyfile"], timeout=20))
        except ValueError as error:
            raise Unsupported("宿主机 Caddy adapt 没有返回有效配置") from error
        return find_reusable_sites(root_text, adapted)

    def discover_legacy_docker(self) -> Plan:
        self.safe(self.legacy_dir, directory=True)
        self.safe(self.backup_root, missing=True, directory=True)
        self.ensure_local_docker()
        ids = self.runner.run(["docker", "ps", "--filter", "label=com.docker.compose.service=caddy", "--filter",
                               f"label=com.docker.compose.project.working_dir={self.legacy_dir}", "--format", "{{.ID}}"] ).split()
        if len(ids) != 1:
            raise Unsupported("未找到唯一运行中的现有 Caddy 容器" if not ids else "检测到多个 Caddy 候选，不能自动选择")
        if not re.fullmatch(r"[a-f0-9]{12,64}", ids[0]):
            raise Unsupported("Caddy 容器标识无效")
        caddy = self.inspect(ids[0])
        labels = caddy.get("Config", {}).get("Labels") or {}
        if not caddy.get("State", {}).get("Running") or labels.get("com.docker.compose.service") != "caddy" or labels.get("com.docker.compose.project.working_dir") != str(self.legacy_dir):
            raise Unsupported("Caddy 运行状态或 Compose 所属目录不匹配")
        return self.build_docker_fragment_plan(caddy)

    def discover_auto(self) -> Plan:
        self.safe(self.backup_root, missing=True, directory=True)
        self.ensure_local_docker()
        raw_ids = self.runner.run(["docker", "ps", "--format", "{{.ID}}"]).split()
        caddy_containers: list[dict] = []
        for identifier in raw_ids:
            if not re.fullmatch(r"[a-f0-9]{12,64}", identifier):
                continue
            container = self.inspect(identifier)
            if self.is_caddy_container(container):
                caddy_containers.append(container)
        if len(caddy_containers) > 1:
            raise Unsupported("检测到多个运行中的 Docker Caddy 容器，不能自动选择")
        if len(caddy_containers) == 1:
            caddy = caddy_containers[0]
            mounts = caddy.get("Mounts", [])
            has_sites_mount = any(mount.get("Destination") == "/etc/caddy/sites" and mount.get("Type") == "bind" for mount in mounts)
            env = {}
            try:
                env = env_values(caddy.get("Config", {}).get("Env", []))
            except Unsupported:
                pass
            env_domain = env.get("RELAY_DOMAIN", "")
            if has_sites_mount and (not self.requested_domain or self.requested_domain.lower() == env_domain.lower() or is_ipv4_address(self.requested_domain)):
                try:
                    return self.build_docker_fragment_plan(caddy)
                except Unsupported:
                    if self.lock_fd is not None:
                        os.close(self.lock_fd)
                        self.lock_fd = None
                    if not self.requested_domain or is_ipv4_address(self.requested_domain):
                        raise
            return self.build_docker_site_plan(caddy)
        return self.discover_host_caddy()

    def discover(self) -> Plan:
        if self.mode == "auto":
            return self.discover_auto()
        return self.discover_legacy_docker()

    def audit_adapted(self, value: object, domain: str, managed: bool, guarded: bool = False) -> None:
        if isinstance(value, list):
            for child in value:
                self.audit_adapted(child, domain, managed, guarded)
        elif isinstance(value, dict):
            route_guarded = guarded
            if "match" in value:
                for matcher in value["match"]:
                    if not isinstance(matcher, dict) or set(matcher) - {"host", "path"}:
                        raise Unsupported("Caddy adapt 包含未知 matcher")
                    if "host" in matcher and matcher["host"] != [domain]:
                        raise Unsupported("Caddy adapt 包含其他站点")
                    paths = matcher.get("path", [])
                    for path in paths:
                        if not ((managed and path in RESERVED) or (guarded and path == "*")):
                            checked_path(path)
                    if paths:
                        route_guarded = True
            for child in value.values():
                self.audit_adapted(child, domain, managed, route_guarded)

    def assert_unchanged(self, plan: Plan) -> None:
        if plan.caddy is not None:
            if metadata_digest(self.inspect(plan.caddy["Id"])) != plan.metadata_digest:
                raise Unsupported("确认期间 Caddy 容器或有效配置已变化，请重新检测")
        if plan.network is not None:
            network = self.docker_json(["network", "inspect", plan.network["Id"]])
            if len(network) != 1 or digest(json.dumps(network[0], sort_keys=True).encode()) != plan.network_digest:
                raise Unsupported("确认期间 Caddy 网络已变化，请重新检测")
        if plan.sites is not None:
            if tuple(sorted(path.name for path in plan.sites.iterdir())) != plan.directory_entries:
                raise Unsupported("确认期间业务片段目录已变化，请重新检测")
        for path, snapshot in plan.snapshots.items():
            if self.read_snapshot(path)[1] != snapshot:
                raise Unsupported("确认期间源配置已变化，未执行部署")
        if plan.target_kind == "docker-fragment":
            root_stat = os.fstat(self.lock_fd)
            if (root_stat.st_dev, root_stat.st_ino) != (plan.snapshots[plan.root].device, plan.snapshots[plan.root].inode):
                raise Unsupported("确认期间根配置已替换")
        backend = self.backend_now()
        if (metadata_digest(backend) if backend else None) != plan.backend_digest:
            raise Unsupported("确认期间后端容器已变化，未执行部署")
        if plan.backend is None and (self.backend_dir.exists() or self.backend_dir.is_symlink()):
            raise Unsupported("确认期间后端目录已出现，拒绝覆盖")
        if plan.sites is not None:
            self.safe(plan.sites, directory=True)
        self.safe(self.backend_dir, missing=plan.backend is None, directory=True)
        self.safe(self.backup_root, missing=True, directory=True)

    def assert_sources_current(self, plan: Plan) -> None:
        # Pull/start/health are await boundaries too: don't deploy a stale plan.
        if plan.caddy is not None:
            if metadata_digest(self.inspect(plan.caddy["Id"])) != plan.metadata_digest:
                raise Failure("部署期间 Caddy 容器发生变化")
        if plan.sites is not None:
            expected_entries = set(plan.directory_entries)
            if plan.fragment is not None and plan.fragment in self.created_files:
                expected_entries.add(plan.fragment.name)
            self.safe(plan.sites, directory=True)
            if set(path.name for path in plan.sites.iterdir()) != expected_entries:
                raise Failure("部署期间业务片段目录发生变化")
        for path, snapshot in plan.snapshots.items():
            if path == plan.root and self.root_modified and self.replaced_root_snapshot is not None:
                if self.read_snapshot(path)[1] != self.replaced_root_snapshot:
                    raise Failure("部署期间已更新的 Caddyfile 发生变化")
                continue
            if self.read_snapshot(path)[1] != snapshot:
                raise Failure("部署期间源配置发生变化")
        for path, (inode, expected) in self.created_files.items():
            snapshot = self.read_snapshot(path)[1]
            if snapshot.inode != inode or (expected is not None and snapshot.digest != expected):
                raise Failure("部署期间本次新增文件发生变化")

    def confirm(self, plan: Plan) -> bool:
        try:
            with self.tty_factory() as tty:
                target_kind = getattr(plan, "target_kind", "docker-fragment")
                if target_kind == "docker-fragment":
                    tty.write("\n自动接入方案（复用现有 HTTPS，不新增站点或证书）：\n"
                              f"  现有 Caddy：{plan.caddy.get('Name', '').lstrip('/')} ({plan.caddy['Id'][:12]})\n"
                              f"  现有网络：{plan.network['Name']} ({plan.network['Id'][:12]})\n"
                              f"  HTTPS：{plan.url}\n"
                              f"  后端：{self.backend_name}（{'复用已核验容器及原密钥' if plan.backend else '新建独立容器'}）\n"
                              f"  镜像：{IMAGE}\n"
                              f"  回环端口：127.0.0.1:{self.local_port} → 8790\n"
                              f"  {'复用' if plan.backend else '新增'}密钥文件：{self.env_file}（目录0700 / 文件0600）\n"
                              f"  {'复用' if plan.fragment in plan.snapshots else '新增'}片段：{plan.fragment}\n"
                              f"  新增私有备份：{self.backup_root}/<事务ID>\n"
                              f"  路由：/agent、/d/*、/healthz → {self.backend_name}:8790\n"
                              "  完成后原生校验并平滑 reload；失败尝试恢复本次变更。\n"
                              "确认自动执行？[y/N]：")
                elif target_kind == "docker-site":
                    network_desc = f"{plan.network['Name']} ({plan.network['Id'][:12]})" if plan.network is not None else "宿主机网络 (host)"
                    action_title = "复用已有 Docker Caddy 站点挂载 Relay 路由（仅接管 /agent、/d/*、/healthz）" if plan.reuse_site else "向已有 Docker Caddy 添加独立 Relay 站点，保留原有站点"
                    site_label = "复用站点" if plan.reuse_site else "新增站点"
                    tty.write(f"\n自动接入方案（{action_title}）：\n"
                              f"  现有 Caddy：{plan.caddy.get('Name', '').lstrip('/')} ({plan.caddy['Id'][:12]})\n"
                              f"  现有网络：{network_desc}\n"
                              f"  {site_label}：{plan.url}\n"
                              f"  后端：{self.backend_name}（{'复用已核验容器及原密钥' if plan.backend else '新建独立容器'}）\n"
                              f"  镜像：{IMAGE}\n"
                              f"  回环端口：127.0.0.1:{self.local_port} → 8790\n"
                              f"  {'复用' if plan.backend else '新增'}密钥文件：{self.env_file}（目录0700 / 文件0600）\n"
                              f"  {'复用' if plan.managed_block_present else '更新'}配置：{plan.root}{'（单文件挂载原地更新）' if plan.single_file_mount else ''}\n"
                              f"  新增私有备份：{self.backup_root}/<事务ID>\n"
                              f"  上游：{plan.upstream}\n"
                              "  完成后原生校验并平滑 reload；失败尝试恢复本次变更。\n"
                              "确认自动执行？[y/N]：")
                else:
                    action_title = "复用已有宿主机 Caddy 站点挂载 Relay 路由（仅接管 /agent、/d/*、/healthz）" if plan.reuse_site else "向已有宿主机 Caddy 添加独立 Relay 站点，保留原有站点"
                    site_label = "复用站点" if plan.reuse_site else "新增站点"
                    tty.write(f"\n自动接入方案（{action_title}）：\n"
                              "  现有 Caddy：宿主机 systemd 服务 caddy.service\n"
                              f"  {site_label}：{plan.url}\n"
                              f"  后端：{self.backend_name}（{'复用已核验容器及原密钥' if plan.backend else '新建独立容器'}）\n"
                              f"  镜像：{IMAGE}\n"
                              f"  回环端口：127.0.0.1:{self.local_port} → 8790\n"
                              f"  {'复用' if plan.backend else '新增'}密钥文件：{self.env_file}（目录0700 / 文件0600）\n"
                              f"  {'复用' if plan.managed_block_present else '更新'}配置：{plan.root}\n"
                              f"  新增私有备份：{self.backup_root}/<事务ID>\n"
                              f"  上游：{plan.upstream}\n"
                              "  完成后执行 caddy validate 并平滑 reload；失败尝试恢复本次变更。\n"
                              "确认自动执行？[y/N]：")
                tty.flush()
                answer = tty.readline(32)
                return answer.endswith("\n") and answer.strip().lower() == "y"
        except (OSError, EOFError):
            return False

    def write_root_in_place(self, plan: Plan, new_text: str, expected_snapshot: Snapshot) -> Snapshot:
        self.safe(plan.root)
        fd = os.open(plan.root, os.O_WRONLY | os.O_NOFOLLOW)
        try:
            info = os.fstat(fd)
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid()
                    or info.st_mode & 0o022 or info.st_nlink != 1
                    or (info.st_ino, info.st_dev) != (expected_snapshot.inode, expected_snapshot.device)
                    or stat.S_IMODE(info.st_mode) != expected_snapshot.mode):
                raise Failure("Caddyfile 在写入前发生变化，拒绝原地覆盖")
            encoded = new_text.encode("utf-8")
            os.ftruncate(fd, 0)
            os.lseek(fd, 0, os.SEEK_SET)
            view = memoryview(encoded)
            written = 0
            while written < len(encoded):
                written += os.write(fd, view[written:])
            os.fsync(fd)
        finally:
            os.close(fd)
        return self.read_snapshot(plan.root)[1]

    def write_root(self, plan: Plan, new_text: str, *, expected_snapshot: Snapshot | None = None) -> Snapshot:
        if plan.single_file_mount:
            return self.write_root_in_place(plan, new_text, expected_snapshot or plan.snapshots[plan.root])
        return self.atomic_replace_root(plan, new_text)

    def pre_validate_root(self, plan: Plan, candidate_text: str) -> None:
        if plan.target_kind == "host-site" or plan.caddy is None:
            return
        self.runner.run(
            ["docker", "exec", "-i", plan.caddy["Id"], "caddy", "validate", "--config", "-", "--adapter", "caddyfile"],
            timeout=30,
            input_text=candidate_text,
        )

    def can_offer_local_docker_proxy(self) -> bool:
        for name in ("http_proxy", "https_proxy", "all_proxy", "no_proxy",
                     "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"):
            if name in os.environ:
                return False
        if self.docker_proxy_dropin.exists() or self.docker_proxy_dropin.is_symlink():
            return False
        try:
            self.safe(self.docker_proxy_dropin, missing=True)
        except Unsupported:
            return False
        if not self.runner.check_local_proxy(LOCAL_PROXY_PORT):
            return False
        try:
            proxies = self.runner.run(["docker", "info", "--format", "{{.HTTPProxy}}|{{.HTTPSProxy}}"], timeout=5).strip()
        except Failure:
            return False
        return proxies == "|"

    def confirm_docker_proxy(self) -> bool:
        try:
            with self.tty_factory() as tty:
                tty.write("\n检测到拉取镜像超时或失败，本机代理 http://127.0.0.1:7890 可用但 Docker 守护进程未配置代理。\n"
                          f"是否写入 {self.docker_proxy_dropin} 并重启 Docker 服务后重试？\n"
                          "警告：重启 Docker 会短暂中断当前运行中的所有容器。\n"
                          "确认配置 Docker 代理并重启重试？[y/N]：")
                tty.flush()
                answer = tty.readline(32)
                return answer.endswith("\n") and answer.strip().lower() == "y"
        except (OSError, EOFError):
            return False

    def configure_local_docker_proxy(self) -> None:
        dropin = self.docker_proxy_dropin
        self.safe(dropin, missing=True)
        missing_dirs: list[Path] = []
        current = dropin.parent
        while not current.exists():
            missing_dirs.append(current)
            current = current.parent
        for directory in reversed(missing_dirs):
            os.mkdir(directory, 0o755)
            self.safe(directory, directory=True)
        content = (
            "[Service]\n"
            f'Environment="HTTP_PROXY=http://{LOCAL_PROXY_HOST}:{LOCAL_PROXY_PORT}"\n'
            f'Environment="HTTPS_PROXY=http://{LOCAL_PROXY_HOST}:{LOCAL_PROXY_PORT}"\n'
            f'Environment="NO_PROXY={DOCKER_NO_PROXY}"\n'
        )
        fd = os.open(dropin, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644)
        try:
            encoded = content.encode("utf-8")
            with os.fdopen(fd, "wb", closefd=False) as stream:
                stream.write(encoded)
                stream.flush()
                os.fsync(fd)
        finally:
            os.close(fd)
        self.runner.run(["systemctl", "daemon-reload"], timeout=30)
        self.runner.run(["systemctl", "restart", "docker"], timeout=60)

    def atomic_replace_root(self, plan: Plan, new_text: str) -> Snapshot:
        self.safe(plan.root)
        snapshot = plan.snapshots[plan.root]
        tmp_path = plan.root.parent / f".claude-remote-relay.{self.transaction}.{uuid.uuid4().hex[:8]}.tmp"
        fd = os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        try:
            encoded = new_text.encode("utf-8")
            with os.fdopen(fd, "wb", closefd=False) as stream:
                stream.write(encoded)
                stream.flush()
                os.fchown(fd, snapshot.uid, snapshot.gid)
                os.fchmod(fd, snapshot.mode)
                os.fsync(fd)
        except BaseException:
            os.close(fd)
            try:
                tmp_path.unlink()
            except OSError:
                pass
            raise
        os.close(fd)
        try:
            os.replace(tmp_path, plan.root)
        except BaseException:
            try:
                tmp_path.unlink()
            except OSError:
                pass
            raise
        return self.read_snapshot(plan.root)[1]

    def mkdir_private(self, path: Path, *, backend: bool = False) -> None:
        self.safe(path, missing=True, directory=True)
        missing: list[Path] = []
        current = path
        while not current.exists():
            missing.append(current)
            current = current.parent
        for directory in reversed(missing):
            os.mkdir(directory, 0o700)
            if backend:
                self.created_dirs.append(directory)
            self.safe(directory, directory=True)

    def write_new(self, path: Path, data: str, *, track: bool = False) -> None:
        self.safe(path, missing=True)
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        try:
            info = os.fstat(fd)
            if track:
                self.created_files[path] = (info.st_ino, None)
            encoded = data.encode()
            with os.fdopen(fd, "wb", closefd=False) as stream:
                stream.write(encoded)
                stream.flush()
                os.fsync(fd)
            if track:
                self.created_files[path] = (info.st_ino, digest(encoded))
        finally:
            os.close(fd)

    def create_backup(self, plan: Plan) -> None:
        self.transaction = uuid.uuid4().hex
        self.backup = self.backup_root / self.transaction
        self.mkdir_private(self.backup)
        manifest = {"version": 1, "transaction": self.transaction,
                    "targetKind": plan.target_kind,
                    "caddyId": plan.caddy["Id"] if plan.caddy is not None else None,
                    "networkId": plan.network["Id"] if plan.network is not None else None,
                    "backendId": plan.backend["Id"] if plan.backend else None,
                    "fragment": str(plan.fragment) if plan.fragment is not None else None,
                    "fragmentExisted": plan.fragment in plan.snapshots if plan.fragment is not None else False,
                    "files": []}
        for number, (path, snapshot) in enumerate(plan.snapshots.items()):
            text, actual = self.read_snapshot(path)
            if actual != snapshot:
                raise Failure("备份前源配置发生变化")
            filename = f"source-{number}.backup"
            self.write_new(self.backup / filename, text)
            manifest["files"].append({"path": str(path), "backup": filename, "sha256": snapshot.digest,
                                      "mode": snapshot.mode, "uid": snapshot.uid, "gid": snapshot.gid})
        self.write_new(self.backup / "manifest.json", json.dumps(manifest, indent=2) + "\n")

    def caddy_command(self, verb: str) -> None:
        if self.plan.target_kind == "host-site":
            if verb == "validate":
                self.runner.run([self.resolved_caddy_bin(), "validate", "--config", str(self.plan.root), "--adapter", "caddyfile"], timeout=30)
            elif verb == "reload":
                self.runner.run(["systemctl", "reload", "caddy"], timeout=30)
            else:
                raise Failure("不支持的宿主机 Caddy 操作")
            return
        self.runner.run(["docker", "exec", self.plan.caddy["Id"], "caddy", verb, "--config", self.plan.caddy_config, "--adapter", "caddyfile"], timeout=30)

    def curl(self, path: str, *, head: bool = False, backend: bool = False) -> str:
        args = ["curl", "--silent", "--show-error", "--noproxy", "*", "--max-time", "5", "--max-redirs", "0"]
        if head:
            args += ["--head", "--output", "/dev/null", "--write-out", "%{http_code}"]
        else:
            args += ["--fail"]
        if backend:
            args += ["--proto", "=http", f"http://127.0.0.1:{self.local_port}{path}"]
        else:
            plan = self.plan
            args += ["--proto", "=https", "--connect-to", f"{plan.domain}:{plan.port}:{plan.connect_host}:{plan.port}", plan.url + path]
        return self.runner.run(args, timeout=8)

    def head_root(self) -> str:
        value = self.curl("/", head=True).strip()
        if not re.fullmatch(r"[1-5][0-9]{2}", value):
            raise Failure("无法确定现有站点根路径 HEAD 响应码")
        return value

    def health(self, *, backend: bool = False) -> None:
        deadline = time.monotonic() + self.health_timeout
        while True:
            try:
                value = json.loads(self.curl("/healthz", backend=backend))
                if isinstance(value, dict) and value.get("ok") is True and isinstance(value.get("version"), str):
                    return
            except (Failure, ValueError):
                pass
            if time.monotonic() >= deadline:
                raise Failure("后端 HTTP 健康检查失败" if backend else "Caddy 本机 HTTPS /healthz 验证失败")
            time.sleep(min(1, max(0, deadline - time.monotonic())))

    def provision(self, plan: Plan) -> str:
        self.stage = "备份配置"
        self.say("[1/5] 保存私有配置备份。")
        self.create_backup(plan)
        self.stage = "启动独立后端"
        self.say("[2/5] 准备独立 Relay 后端。")
        secret = plan.secret
        if plan.backend is None:
            secret = secrets.token_hex(32)
            self.mkdir_private(self.backend_dir, backend=True)
            self.write_new(self.env_file, f"RELAY_SECRET={secret}\nRELAY_HOST=0.0.0.0\nRELAY_PORT=8790\n", track=True)
            self.say("正在拉取后端镜像（最长180秒）……")
            try:
                self.runner.run(["docker", "pull", IMAGE], timeout=180)
            except CommandTimeout as error:
                if not self._docker_proxy_retried and self.can_offer_local_docker_proxy():
                    self.pull_proxy_recoverable = True
                    raise CommandTimeout("拉取后端镜像超时；检测到本机代理 127.0.0.1:7890 可用，但 Docker 守护进程未配置代理") from error
                raise CommandTimeout("拉取后端镜像超时；请检查网络或 Docker 代理配置后重试") from error
            except Failure as error:
                if not self._docker_proxy_retried and self.can_offer_local_docker_proxy():
                    self.pull_proxy_recoverable = True
                    raise Failure("拉取后端镜像失败；检测到本机代理 127.0.0.1:7890 可用，但 Docker 守护进程未配置代理", diagnostic=error.diagnostic) from error
                raise
            self.assert_sources_current(plan)
            self.backend_attempted = True
            # create then start makes the immutable ID available before startup.
            create_cmd = ["docker", "create", "--name", self.backend_name,
                          "--label", f"{OWNER_LABEL}={OWNER}", "--label", f"{TXN_LABEL}={self.transaction}",
                          "--restart", "unless-stopped", "--env-file", str(self.env_file)]
            if plan.network is not None:
                create_cmd += ["--network", plan.network["Id"], "--network-alias", self.backend_name]
            create_cmd += ["-p", f"127.0.0.1:{self.local_port}:8790", IMAGE]
            identifier = self.runner.run(create_cmd, timeout=45).strip()
            if not re.fullmatch(r"[a-f0-9]{64}", identifier):
                raise Failure("Docker 未返回唯一后端容器 ID")
            self.created_backend_id = identifier
            self.verify_owned(self.inspect(identifier))
            self.runner.run(["docker", "start", identifier], timeout=45)
        elif plan.network is not None and plan.network["Name"] not in plan.backend.get("NetworkSettings", {}).get("Networks", {}):
            self.attachment_attempted = True
            self.runner.run(["docker", "network", "connect", "--alias", self.backend_name, plan.network["Id"], plan.backend["Id"]], timeout=30)
        self.stage = "后端健康检查"
        if plan.target_kind == "docker-fragment":
            self.say("[3/5] 检查后端 HTTP 健康状态并接入三条路由。")
        else:
            self.say("[3/5] 检查后端 HTTP 健康状态并写入独立 Relay 站点。")
        self.health(backend=True)
        self.assert_sources_current(plan)
        if plan.target_kind == "docker-fragment":
            if plan.fragment not in plan.snapshots:
                self.stage = "写入托管片段"
                # Record intent before opening, so a signal during the write is reversible.
                self.fragment_written = True
                self.write_new(plan.fragment, self.fragment_content, track=True)
        elif not plan.managed_block_present:
            if plan.reuse_site:
                _present, route_block = inspect_site_managed_block(plan.original_root_text or "", plan.domain, plan.upstream)
                updated_text = insert_site_managed_block(plan.original_root_text or "", plan.domain, route_block)
            else:
                updated_text = append_managed_block(
                    plan.original_root_text or "",
                    managed_site_block(plan.domain, plan.upstream, ip_tls=plan.ip_tls),
                )
            if plan.single_file_mount:
                self.stage = "预校验 Caddy 配置"
                self.pre_validate_root(plan, updated_text)
            self.stage = "写入托管站点配置"
            self.root_modified = True
            self.replaced_root_snapshot = self.write_root(plan, updated_text)
        self.stage = "Caddy validate"
        self.say("[4/5] 原生校验 Caddy 并平滑 reload。")
        self.caddy_command("validate")
        self.assert_sources_current(plan)
        self.stage = "Caddy 平滑 reload"
        self.caddy_command("reload")
        self.stage = "验证原站点和 Relay HTTPS"
        if plan.target_kind == "docker-fragment":
            self.say("[5/5] 检查本机 HTTPS 和原站点根路径 HEAD 响应。")
        else:
            self.say("[5/5] 检查本机 HTTPS（新站点首次签发证书可能需要数十秒）。")
        self.health()
        self.assert_sources_current(plan)
        backend = self.backend_now()
        if backend is None or self.check_backend(backend, {}) != secret:
            raise Failure("部署后的后端身份或密钥未通过最终核验")
        if plan.backend is not None and backend["Id"] != plan.backend["Id"]:
            raise Failure("已有后端身份在部署期间变化")
        if self.created_backend_id is not None:
            self.verify_owned(backend)
        return secret

    def verify_owned(self, backend: dict) -> None:
        labels = backend.get("Config", {}).get("Labels") or {}
        if (backend.get("Name") != "/" + self.backend_name or labels.get(OWNER_LABEL) != OWNER
                or labels.get(TXN_LABEL) != self.transaction or (self.created_backend_id is not None and backend.get("Id") != self.created_backend_id)):
            raise Failure("本次创建的后端身份或事务标签发生变化，拒绝删除")

    def remove_created_file(self, path: Path) -> None:
        if path not in self.created_files:
            return
        inode, expected_digest = self.created_files[path]
        self.safe(path)
        _text, snapshot = self.read_snapshot(path)
        if snapshot.inode != inode or (expected_digest is not None and snapshot.digest != expected_digest):
            raise Failure("本次新增文件已被其他进程替换，拒绝删除")
        # path was resolved and ownership checked immediately before deletion.
        path.unlink()
        del self.created_files[path]

    def rollback(self) -> list[str]:
        failures: list[str] = []
        plan = self.plan
        def attempt(label: str, action: Callable[[], None]) -> None:
            try:
                action()
            except BaseException:
                failures.append(label)
        if plan is not None and self.root_modified:
            def restore_root() -> None:
                if plan.caddy is not None and metadata_digest(self.inspect(plan.caddy["Id"])) != plan.metadata_digest:
                    raise Failure("Caddy 身份变化")
                current_snapshot = self.read_snapshot(plan.root)[1]
                if current_snapshot == plan.snapshots[plan.root]:
                    return
                if self.replaced_root_snapshot is not None and current_snapshot != self.replaced_root_snapshot:
                    raise Failure("Caddyfile 已被其他进程修改，拒绝覆盖恢复")
                self.write_root(
                    plan,
                    plan.original_root_text or "",
                    expected_snapshot=self.replaced_root_snapshot or plan.snapshots[plan.root],
                )
                self.replaced_root_snapshot = None
                self.caddy_command("validate")
                self.caddy_command("reload")
            attempt("原 Caddyfile 恢复或 reload 失败", restore_root)
        if plan is not None and self.fragment_written:
            attempt("托管片段恢复失败", lambda: self.remove_created_file(plan.fragment))
            def restore_caddy() -> None:
                def check_original() -> None:
                    if metadata_digest(self.inspect(plan.caddy["Id"])) != plan.metadata_digest:
                        raise Failure("Caddy 身份变化")
                    self.safe(plan.sites, directory=True)
                    if tuple(sorted(path.name for path in plan.sites.iterdir())) != plan.directory_entries:
                        raise Failure("片段目录含其他进程的变更，拒绝 reload")
                    for path, snapshot in plan.snapshots.items():
                        if path != self.env_file and self.read_snapshot(path)[1] != snapshot:
                            raise Failure("原配置已变化")
                check_original()
                self.caddy_command("validate")
                check_original()
                self.caddy_command("reload")
            attempt("原 Caddy 配置 reload 失败", restore_caddy)
        if plan is not None and self.attachment_attempted:
            def detach() -> None:
                backend = self.backend_now()
                if backend is None or backend["Id"] != plan.backend["Id"]:
                    raise Failure("已有后端身份变化")
                if plan.network["Name"] in backend.get("NetworkSettings", {}).get("Networks", {}):
                    self.runner.run(["docker", "network", "disconnect", plan.network["Id"], backend["Id"]], timeout=30)
            attempt("新增网络连接撤销失败", detach)
        if self.backend_attempted:
            def remove_backend() -> None:
                backend = self.backend_now()
                if backend is not None:
                    self.verify_owned(backend)
                    self.runner.run(["docker", "rm", "-f", backend["Id"]], timeout=30)
            attempt("本次新增后端清理失败", remove_backend)
        # If a newly created container cannot be removed, retain its env file/key.
        if "本次新增后端清理失败" not in failures:
            for path in list(self.created_files):
                if plan is not None and path == plan.fragment:
                    continue
                attempt("新增密钥文件清理失败", lambda path=path: self.remove_created_file(path))
            for directory in reversed(self.created_dirs):
                def remove_directory(directory: Path = directory) -> None:
                    self.safe(directory, directory=True)
                    directory.rmdir()
                attempt("新增后端目录清理失败", remove_directory)
        return failures

    def execute(self) -> int:
        handlers: dict[int, object] = {}
        def on_signal(signum: int, _frame: object) -> None:
            raise Cancelled(signum)
        try:
            for signum in (signal.SIGINT, signal.SIGTERM):
                handlers[signum] = signal.signal(signum, on_signal)
            try:
                self.plan = self.discover()
            except (Unsupported, Failure) as error:
                self.say(f"不支持自动接入：{error}；未修改配置。")
                return 2
            if not self._auto_confirmed and not self.confirm(self.plan):
                self.say("已取消；未修改现有配置或创建后端。")
                return 3
            try:
                self.assert_unchanged(self.plan)
            except (Unsupported, Failure) as error:
                self.say(f"不支持自动接入：{error}；未修改配置。")
                return 2
            if self.plan.target_kind == "docker-fragment" or self.plan.reuse_site:
                self.stage = "原站点 HEAD 预检"
                before = self.head_root()
                secret = self.provision(self.plan)
                if self.head_root() != before:
                    raise Failure("原站点根路径 HEAD 响应码发生变化")
            else:
                secret = self.provision(self.plan)
            self.assert_sources_current(self.plan)
            self.say("服务器本机检查通过；尚未验证公网连接。")
            self.say("请在 Mac 终端执行（包含密钥，请妥善保管）：")
            self.say(f"  cr relay add {self.plan.url} {secret}")
            self.say("然后在 Mac 执行 cr relay status，确认公网连接；Mac 完成连接确认后才算接入完成。")
            return 0
        except (Cancelled, KeyboardInterrupt, Exception) as error:
            signum = error.signum if isinstance(error, Cancelled) else signal.SIGINT if isinstance(error, KeyboardInterrupt) else None
            for value in handlers:
                signal.signal(value, signal.SIG_IGN)
            should_retry_proxy = signum is None and self.pull_proxy_recoverable and not self._docker_proxy_retried
            failures = self.rollback()
            if failures:
                self.say("自动接入失败；回滚未完全成功：" + "；".join(failures) + "。")
            else:
                self.say(f"自动接入{'已取消' if signum else '失败'}（阶段：{self.stage}）；本次变更已恢复，原有资源保留。")
            if isinstance(error, (Unsupported, Failure)):
                # These exception messages are static, trusted reasons from this
                # module. Arbitrary exception text and diagnostic stderr stay private.
                self.say(f"失败原因：{error}。")
            if self.backup is not None:
                self.say(f"私有备份保留于：{self.backup}")
            if should_retry_proxy and not failures and self.confirm_docker_proxy():
                try:
                    self.configure_local_docker_proxy()
                except (Unsupported, Failure) as proxy_error:
                    self.say(f"配置 Docker 代理失败：{proxy_error}。")
                    return 1
                self._docker_proxy_retried = True
                self._auto_confirmed = True
                self._reset_transaction_state()
                if self.lock_fd is not None:
                    os.close(self.lock_fd)
                    self.lock_fd = None
                for signum_item, handler in handlers.items():
                    signal.signal(signum_item, handler)
                return self.execute()
            return 128 + signum if signum else 1
        finally:
            if self.lock_fd is not None:
                os.close(self.lock_fd)
                self.lock_fd = None
            for signum, handler in handlers.items():
                signal.signal(signum, handler)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="检测并确认一次，将独立 Relay 后端接入现有 Docker 或宿主机 Caddy。")
    parser.add_argument("--legacy-dir", default="/opt/claude-remote-relay", help="现有 Compose 部署的绝对目录（legacy 模式使用）")
    parser.add_argument("--mode", choices=("legacy", "auto"), default="legacy", help="检测模式：legacy（仅检查 legacy-dir）或 auto（检测任意 Docker Caddy 或宿主机 systemd Caddy）")
    parser.add_argument("--domain", default="", help="可选：Relay 访问域名（用于向已有 Caddy 新增独立站点）")
    parser.add_argument("--reuse-site", action="store_true", help="将 Relay 路由（/agent、/d/*、/healthz）挂载到已有 HTTPS 站点")
    parser.add_argument("--list-sites", action="store_true", help="只读输出可复用的已有 HTTPS 站点列表（JSON）")
    arguments = parser.parse_args(argv)
    if os.geteuid() != 0:
        print("自动接入需要 root 权限。", file=sys.stderr)
        return 1
    if arguments.list_sites:
        helper = AutoProxy(Path(arguments.legacy_dir), mode=arguments.mode)
        try:
            sites = helper.list_reusable_sites()
        except (Unsupported, Failure):
            print(json.dumps({"sites": []}))
            return 2
        finally:
            if helper.lock_fd is not None:
                os.close(helper.lock_fd)
                helper.lock_fd = None
        print(json.dumps({"sites": sites}))
        return 0
    health_timeout = 90.0 if arguments.mode == "auto" else 45.0
    return AutoProxy(Path(arguments.legacy_dir), mode=arguments.mode,
                     requested_domain=arguments.domain or None,
                     health_timeout=health_timeout,
                     reuse_site=arguments.reuse_site).execute()


if __name__ == "__main__":
    sys.exit(main())
