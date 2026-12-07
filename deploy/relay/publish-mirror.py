#!/usr/bin/env python3
"""Publish an immutable Relay bundle through an existing mounted Caddy sites dir."""
from __future__ import annotations

import argparse
import ast
import base64
import binascii
from contextlib import contextmanager
import fcntl
import gzip
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import re
import shutil
import signal
import stat
import subprocess
import sys
import urllib.parse
import uuid

FRAGMENT_NAME = "claude-remote-relay-mirror.caddy"
PUBLIC_DIRECTORY = "claude-remote-relay-mirror"
PREFIX = "/relay-downloads"
FRAGMENT = "# claude-remote relay mirror v1\nhandle_path /relay-downloads/* {\n  root * /etc/caddy/sites/claude-remote-relay-mirror\n  file_server\n}\n"
SIGNALS = (signal.SIGINT, signal.SIGTERM, signal.SIGHUP, signal.SIGQUIT)
WRAPPER_LIMIT = 32 * 1024 * 1024


class PublishError(Exception):
    pass


class Cancelled(BaseException):
    def __init__(self, signum):
        self.signum = signum


@contextmanager
def blocked_signals():
    previous = signal.pthread_sigmask(signal.SIG_BLOCK, SIGNALS)
    try:
        yield
    finally:
        signal.pthread_sigmask(signal.SIG_SETMASK, previous)


@contextmanager
def cancellation_handlers(*, ignore=False):
    def cancelled(signum, _frame):
        raise Cancelled(signum)
    previous = {sig: signal.signal(sig, signal.SIG_IGN if ignore else cancelled) for sig in SIGNALS}
    try:
        yield
    finally:
        for sig, handler in previous.items():
            signal.signal(sig, handler)


class Runner:
    def __init__(self):
        self.docker_host = None

    def run(self, argv, timeout=30):
        env = os.environ.copy()
        if argv[0] == "docker" and self.docker_host:
            env.update(DOCKER_HOST=self.docker_host, DOCKER_CONTEXT="")
        process = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                   stderr=subprocess.PIPE, text=True, env=env, start_new_session=True)
        try:
            stdout, _stderr = process.communicate(timeout=timeout)
            if process.returncode:
                raise PublishError("本机校验或发布命令失败；未输出原始配置诊断")
            return stdout
        except BaseException:
            # A parent can exit while descendants still hold its output pipes.
            try:
                os.killpg(process.pid, 15)
            except ProcessLookupError:
                pass
            try:
                process.communicate(timeout=2)
            except subprocess.TimeoutExpired:
                try:
                    os.killpg(process.pid, 9)
                except ProcessLookupError:
                    pass
                process.communicate(timeout=3)
            raise


def sha_file(path):
    value = hashlib.sha256()
    with path.open("rb") as source:
        for block in iter(lambda: source.read(1024 * 1024), b""):
            value.update(block)
    return value.hexdigest()


def check_path(path, *, directory=False, uid=None):
    path = Path(path)
    if not path.is_absolute() or path.resolve() != path:
        raise PublishError("发布路径必须为无软链的绝对路径")
    info = path.lstat()
    if path.is_symlink() or (directory and not stat.S_ISDIR(info.st_mode)) or (not directory and not stat.S_ISREG(info.st_mode)):
        raise PublishError("发布路径类型不安全")
    if uid is not None and info.st_uid != uid:
        raise PublishError("发布路径所有者不匹配")
    if info.st_mode & 0o022:
        raise PublishError("发布路径不能允许其他用户写入")
    if not directory and info.st_nlink != 1:
        raise PublishError("发布文件不能为硬链接")
    return info


def snapshot(path):
    info = check_path(path)
    return (info.st_dev, info.st_ino, info.st_uid, info.st_gid, info.st_mode, sha_file(path))


def directory_identity(path):
    if not path.exists() and not path.is_symlink():
        return None
    info = check_path(path, directory=True, uid=os.getuid())
    return (info.st_dev, info.st_ino, info.st_uid, info.st_gid, info.st_mode)


def load_helper(name):
    path = Path(__file__).resolve().with_name(name)
    check_path(path, uid=os.getuid())
    spec = importlib.util.spec_from_file_location("relay_mirror_" + path.stem.replace("-", "_"), path)
    if spec is None or spec.loader is None:
        raise PublishError("同版本发布校验工具不可用")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    # The publisher is read-only in preview, including its own tools directory.
    exec(compile(path.read_bytes(), str(path), "exec"), module.__dict__)
    return module


def validate_wrapper(path, base, manifest_sha):
    """Validate the actual fixed payload without executing shell or payload code."""
    builder = load_helper("build-mirror.py")
    if path.stat().st_size > WRAPPER_LIMIT:
        raise PublishError("安装入口超过大小上限")
    header = ("#!/usr/bin/env bash\n"
              "# Immutable Relay download entry; Python payload never reads curl stdin.\n"
              "exec python3 - \"$@\" <<'RELAY_MIRROR_PAYLOAD_PY'\n")
    footer = "\nRELAY_MIRROR_PAYLOAD_PY\n"
    try:
        wrapper = path.read_bytes().decode("utf-8")
        if not wrapper.startswith(header) or not wrapper.endswith(footer):
            raise PublishError("安装入口不是同版本的完整固定包装脚本")
        tree = ast.parse(wrapper[len(header):-len(footer)])
        constants = {}
        for statement in tree.body:
            if isinstance(statement, ast.Assign):
                for target in statement.targets:
                    if isinstance(target, ast.Name) and target.id in ("PAYLOAD", "BASE", "SHA", "ALLOWED"):
                        if target.id in constants:
                            raise PublishError("安装入口包含重复固定参数")
                        constants[target.id] = ast.literal_eval(statement.value)
        if (set(constants) != {"PAYLOAD", "BASE", "SHA", "ALLOWED"}
                or constants["BASE"] != base or constants["SHA"] != manifest_sha
                or constants["ALLOWED"] != builder.PAYLOAD_FILES or not isinstance(constants["PAYLOAD"], str)):
            raise PublishError("安装入口没有固定到本次 HTTPS 发布及清单摘要")
        compressed = base64.b64decode(constants["PAYLOAD"], validate=True)
        if len(compressed) > WRAPPER_LIMIT:
            raise PublishError("安装入口压缩载荷超过上限")
        with gzip.GzipFile(fileobj=io.BytesIO(compressed)) as stream:
            expanded = stream.read(WRAPPER_LIMIT + 1)
        if len(expanded) > WRAPPER_LIMIT:
            raise PublishError("安装入口展开载荷超过上限")
        payload = builder.strict_json(expanded)
        if not isinstance(payload, dict) or set(payload) != set(builder.PAYLOAD_FILES):
            raise PublishError("安装入口载荷文件集不匹配")
        for name in builder.PAYLOAD_FILES:
            source = Path(__file__).resolve().with_name(name)
            check_path(source, uid=os.getuid())
            if (source.stat().st_size > 4 * 1024 * 1024 or not isinstance(payload[name], str)
                    or base64.b64decode(payload[name], validate=True) != source.read_bytes()):
                raise PublishError("安装入口内嵌文件与同版本源码不匹配")
        code = (builder.WRAPPER_PYTHON.replace("__PAYLOAD__", repr(constants["PAYLOAD"]))
                .replace("__BASE__", repr(base)).replace("__SHA__", repr(manifest_sha))
                .replace("__ALLOWED__", repr(builder.PAYLOAD_FILES)))
        if wrapper != header + code + footer:
            raise PublishError("安装入口包含非托管执行内容")
    except PublishError:
        raise
    except (ValueError, TypeError, UnicodeError, SyntaxError, binascii.Error, OSError, EOFError, RecursionError, builder.Failure):
        raise PublishError("安装入口不是有效的固定载荷包装脚本") from None


def valid_base(value):
    runtime = load_helper("image-bundle.py")
    try:
        runtime.validate_settings(value, "0" * 64)
    except runtime.ImageBundleError:
        raise PublishError("下载站必须为安全的无凭据 HTTPS 地址") from None
    try:
        parsed = urllib.parse.urlsplit(value)
        port = parsed.port
    except ValueError as error:
        raise PublishError("下载站地址不合法") from error
    if (parsed.scheme != "https" or not parsed.hostname or parsed.username is not None or
            parsed.password is not None or parsed.query or parsed.fragment or parsed.path.rstrip("/") != PREFIX or
            any(c.isspace() or ord(c) < 32 for c in value)):
        raise PublishError("下载站必须为无凭据的 HTTPS 地址，路径为 /relay-downloads")
    return value.rstrip("/"), parsed.hostname, port or 443


def bundle_inventory(bundle):
    check_path(bundle, directory=True)
    manifest_path = bundle / "mirror-manifest.json"
    check_path(manifest_path)
    if manifest_path.stat().st_size > 65536:
        raise PublishError("发布清单过大")
    runtime = load_helper("image-bundle.py")
    try:
        value = runtime.validate_manifest(manifest_path.read_bytes())
    except runtime.ImageBundleError:
        raise PublishError("发布清单不匹配同版本安装工具的严格格式") from None
    inventory = {"install.sh": None, "mirror-manifest.json": sha_file(manifest_path)}
    for components in value["images"].values():
        for entry in components.values():
            name = entry["file"]
            file = bundle / name
            check_path(file)
            if file.stat().st_size != entry["size"] or sha_file(file) != entry["sha256"]:
                raise PublishError("镜像大小或 SHA256 校验失败")
            inventory[name] = entry["sha256"]
    for file in bundle.rglob("*"):
        if file.is_dir():
            check_path(file, directory=True)
            if file.relative_to(bundle).as_posix() != "images":
                raise PublishError("发布目录含未知子目录")
        elif file.relative_to(bundle).as_posix() not in inventory:
            raise PublishError("发布目录含未知文件")
    check_path(bundle / "install.sh")
    inventory["install.sh"] = sha_file(bundle / "install.sh")
    return value, inventory


def atomic_write(path, data, mode=0o644, *, replace=True):
    check_path(path.parent, directory=True, uid=os.getuid())
    if path.exists() or path.is_symlink():
        check_path(path, uid=os.getuid())
    if path.resolve() != path:
        raise PublishError("目标路径不是预期绝对路径")
    tmp = path.parent / ("." + path.name + "." + uuid.uuid4().hex)
    descriptor = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), mode)
    try:
        with os.fdopen(descriptor, "wb") as target:
            target.write(data)
            target.flush()
            os.fsync(target.fileno())
        if replace:
            os.replace(tmp, path)
        else:
            os.link(tmp, path, follow_symlinks=False)
    finally:
        if tmp.exists():
            if tmp.resolve() != tmp or tmp.is_symlink():
                raise PublishError("临时文件被替换，拒绝清理")
            tmp.unlink()


class Publisher:
    def __init__(self, bundle, base_url, container, *, runner=None,
                 state_dir=Path("/var/lib/claude-remote-relay-mirror"), uid=None):
        self.bundle = Path(bundle)
        self.base, self.host, self.port = valid_base(base_url)
        self.container = container
        self.runner = runner or Runner()
        self.state_dir = Path(state_dir)
        self.uid = os.getuid() if uid is None else uid
        self.stage = None
        self.added_fragment = False
        self.reloaded = False
        self.committed = False

    def command(self, argv, timeout=30):
        return self.runner.run(argv, timeout=timeout)

    def inspect(self):
        data = json.loads(self.command(["docker", "container", "inspect", self.container]))
        if not isinstance(data, list) or len(data) != 1:
            raise PublishError("Caddy 容器不唯一")
        obj = data[0]
        if not re.fullmatch(r"[a-f0-9]{64}", obj.get("Id", "")) or not obj.get("State", {}).get("Running"):
            raise PublishError("目标 Caddy 未运行")
        args = obj.get("Args", [])
        if (obj.get("Path", "").rsplit("/", 1)[-1] != "caddy" or
                args != ["run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]):
            raise PublishError("只支持已识别的标准 Caddy 启动方式")
        return obj

    @staticmethod
    def identity(obj):
        return json.dumps({"id": obj["Id"], "path": obj.get("Path"), "args": obj.get("Args"),
                           "mounts": sorted(obj.get("Mounts", []), key=lambda v: json.dumps(v, sort_keys=True))}, sort_keys=True)

    def assert_public_current(self):
        if (directory_identity(self.public) != self.public_snapshot or
                directory_identity(self.public / "releases") != self.releases_snapshot):
            raise PublishError("发布期间公共目录被外部替换")

    def unchanged(self):
        self.assert_public_current()
        state = self.state_dir / "state.json"
        current_state = snapshot(state) if state.exists() or state.is_symlink() else None
        if current_state != self.state_snapshot:
            raise PublishError("发布期间管理记录被外部修改")
        if self.identity(self.inspect()) != self.original_identity:
            raise PublishError("发布期间 Caddy 容器或挂载发生变化")
        current = {p.name: snapshot(p) for p in self.sites.glob("*.caddy") if p.name != FRAGMENT_NAME}
        if current != self.sources or snapshot(self.root) != self.root_snapshot:
            raise PublishError("发布期间原有代理配置发生变化")
        current_fragment = snapshot(self.fragment) if self.fragment.exists() or self.fragment.is_symlink() else None
        if current_fragment != self.fragment_snapshot:
            raise PublishError("托管镜像路由被其他程序修改")
        entry = self.public / "install.sh"
        current_entry = snapshot(entry) if entry.exists() or entry.is_symlink() else None
        if current_entry != self.entry_snapshot:
            raise PublishError("发布期间最新安装入口发生变化")

    def probe(self, relative):
        url = self.base + "/" + relative
        return self.command(["curl", "-q", "--fail", "--silent", "--show-error", "--proto", "=https", "--noproxy", "*",
                             "--connect-timeout", "5", "--max-time", "20", "--connect-to",
                             f"{self.host}:{self.port}:127.0.0.1:{self.port}", url], timeout=25)

    def plan(self):
        self.manifest, self.files = bundle_inventory(self.bundle)
        self.release = self.manifest["release"]
        validate_wrapper(self.bundle / "install.sh", self.base + "/releases/" + self.release,
                         self.files["mirror-manifest.json"])
        if hasattr(self.runner, "docker_host"):
            endpoint = (os.environ.get("DOCKER_HOST") if not os.environ.get("DOCKER_CONTEXT") else None)
            endpoint = endpoint or self.command(["docker", "context", "inspect", "--format", "{{.Endpoints.docker.Host}}"])
            endpoint = endpoint.strip()
            if not endpoint.startswith("unix:///") or "\n" in endpoint:
                raise PublishError("镜像发布只允许本机 Docker Unix socket")
            self.runner.docker_host = endpoint
        obj = self.inspect()
        self.container = obj["Id"]
        self.original_identity = self.identity(obj)
        mounts = {m["Destination"]: m for m in obj.get("Mounts", [])}
        for target in ("/etc/caddy/Caddyfile", "/etc/caddy/sites"):
            if target not in mounts or mounts[target].get("Type") != "bind":
                raise PublishError("Caddy 缺少已识别的配置与站点目录绑定")
        self.root = Path(mounts["/etc/caddy/Caddyfile"]["Source"])
        self.sites = Path(mounts["/etc/caddy/sites"]["Source"])
        check_path(self.root, uid=self.uid)
        check_path(self.sites, directory=True, uid=self.uid)
        if "import /etc/caddy/sites/*.caddy" not in self.root.read_text():
            raise PublishError("根配置没有预期的站点导入")
        self.root_snapshot = snapshot(self.root)
        self.sources = {p.name: snapshot(p) for p in self.sites.glob("*.caddy") if p.name != FRAGMENT_NAME}
        self.fragment = self.sites / FRAGMENT_NAME
        if self.fragment.exists() or self.fragment.is_symlink():
            check_path(self.fragment, uid=self.uid)
            if self.fragment.read_text() != FRAGMENT:
                raise PublishError("同名镜像路由已存在且不属于本发布工具")
        self.fragment_snapshot = snapshot(self.fragment) if self.fragment.exists() else None
        adapted = json.loads(self.command(["docker", "exec", self.container, "caddy", "adapt", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]))
        native = load_helper("auto-proxy.py")
        hosts = set()
        managed_routes = 0
        def collect(value):
            nonlocal managed_routes
            if isinstance(value, dict):
                if value.get("match") == [{"path": [PREFIX + "/*"]}] and self.fragment_snapshot is not None:
                    try:
                        native.check_mirror_route(value)
                    except native.Unsupported:
                        raise PublishError("镜像路由不匹配唯一托管 native 模板") from None
                    managed_routes += 1
                    if managed_routes > 1:
                        raise PublishError("托管镜像路由重复")
                    return
                for matcher in value.get("match", []) if isinstance(value.get("match", []), list) else []:
                    if not isinstance(matcher, dict):
                        raise PublishError("原生代理 matcher 格式不匹配")
                    hosts.update(matcher.get("host", []))
                    for pattern in matcher.get("path", []):
                        if not isinstance(pattern, str):
                            raise PublishError("原生代理路径格式不匹配")
                        stem = pattern.removesuffix("*")
                        if (stem.startswith(PREFIX) or
                                (pattern.endswith("*") and (PREFIX + "/").startswith(stem))):
                            raise PublishError("下载路径已经被其他路由占用")
                for child in value.values():
                    collect(child)
            elif isinstance(value, list):
                for child in value:
                    collect(child)
        collect(adapted.get("apps", {}).get("http", {}))
        if self.fragment_snapshot is not None and managed_routes != 1:
            raise PublishError("已有托管片段没有唯一对应的 native 路由")
        if hosts != {self.host}:
            raise PublishError("下载地址与现有单站点 HTTPS 主机不匹配")
        self.public = self.sites / PUBLIC_DIRECTORY
        self.public_snapshot = directory_identity(self.public)
        self.releases_snapshot = directory_identity(self.public / "releases")
        state = self.state_dir / "state.json"
        old = None
        if self.state_dir.exists() or self.state_dir.is_symlink():
            check_path(self.state_dir, directory=True, uid=self.uid)
            if state.exists() or state.is_symlink():
                check_path(state, uid=self.uid)
                old = json.loads(state.read_text())
                if not isinstance(old, dict):
                    raise PublishError("已有管理记录不是有效对象")
                if old.get("public") != str(self.public) or old.get("base") != self.base:
                    raise PublishError("已有镜像站管理记录不匹配")
        if old is not None:
            for key, identity in (("public_identity", self.public_snapshot),
                                  ("releases_identity", self.releases_snapshot)):
                expected = list(identity) if identity is not None else None
                if old.get(key) != expected:
                    raise PublishError("公共目录身份与持久管理记录不匹配，拒绝接管")
        if self.public.exists() or self.public.is_symlink():
            check_path(self.public, directory=True, uid=self.uid)
            if old is None:
                raise PublishError("公共目录已存在，但没有本工具的管理记录")
            entry = self.public / "install.sh"
            if entry.exists() or entry.is_symlink():
                check_path(entry, uid=self.uid)
                if old.get("entry_sha256") != sha_file(entry):
                    raise PublishError("已有安装入口被其他程序修改")
        self.state_snapshot = snapshot(state) if state.exists() or state.is_symlink() else None
        entry = self.public / "install.sh"
        self.entry_snapshot = snapshot(entry) if entry.exists() or entry.is_symlink() else None
        required = sum((self.bundle / name).stat().st_size for name in self.files)
        if shutil.disk_usage(self.sites).free < required + 64 * 1024 ** 2:
            raise PublishError("镜像发布可用磁盘空间不足")
        return {"base": self.base, "release": self.release, "container": self.container,
                "new_fragment": not self.fragment.exists(), "files": len(self.files),
                "bytes": sum((self.bundle / name).stat().st_size for name in self.files)}

    def cleanup_stage(self):
        if self.stage is None or not self.stage.exists():
            return
        stage = self.stage
        if stage.parent != self.sites or not stage.name.startswith(".relay-mirror-stage-"):
            raise PublishError("临时目录不是本次发布路径，拒绝清理")
        check_path(stage, directory=True, uid=self.uid)
        files = [p for p in stage.rglob("*") if not p.is_dir()]
        for file in files:
            if file.relative_to(stage).as_posix() not in self.files:
                raise PublishError("临时目录含未知文件，拒绝清理")
            check_path(file, uid=self.uid)
        directories = sorted([p for p in stage.rglob("*") if p.is_dir()], reverse=True)
        for directory in directories:
            check_path(directory, directory=True, uid=self.uid)
            if directory.relative_to(stage).as_posix() != "images":
                raise PublishError("临时目录含未知目录，拒绝清理")
        for file in files:
            file.unlink()
        for directory in directories:
            directory.rmdir()
        stage.rmdir()
        self.stage = None

    def apply(self):
        with cancellation_handlers():
            try:
                return self._apply()
            except Cancelled:
                if self.committed:
                    return self.result_plan
                raise
            finally:
                with cancellation_handlers(ignore=True):
                    self.cleanup_stage()

    def write_state(self, *, complete=False, replace=True):
        # Call under blocked_signals together with directory creation/tracking or
        # the final committed flag, so retries never infer ownership from a path.
        state = self.state_dir / "state.json"
        current = snapshot(state) if state.exists() or state.is_symlink() else None
        if current != self.state_snapshot:
            raise PublishError("发布期间管理记录被外部修改")
        record = {"schema": 1, "base": self.base, "public": str(self.public),
                  "public_identity": list(self.public_snapshot) if self.public_snapshot is not None else None,
                  "releases_identity": list(self.releases_snapshot) if self.releases_snapshot is not None else None,
                  "status": "complete" if complete else "preparing"}
        if complete:
            record.update(release=self.release, manifest_sha256=self.files["mirror-manifest.json"],
                          entry_sha256=self.files["install.sh"])
        atomic_write(state, (json.dumps(record, sort_keys=True) + "\n").encode(), 0o600, replace=replace)
        self.state_snapshot = snapshot(state)

    def _apply(self):
        plan = self.plan()
        self.result_plan = plan
        if not self.state_dir.exists():
            self.state_dir.mkdir(mode=0o700, parents=False)
        check_path(self.state_dir, directory=True, uid=self.uid)
        lock = self.state_dir / "publish.lock"
        if lock.exists() or lock.is_symlink():
            check_path(lock, uid=self.uid)
        descriptor = os.open(lock, os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0), 0o600)
        with os.fdopen(descriptor, "r+") as locked, self.root.open("rb") as root_lock:
            lock_info = check_path(lock, uid=self.uid)
            opened = os.fstat(locked.fileno())
            if (opened.st_dev, opened.st_ino) != (lock_info.st_dev, lock_info.st_ino):
                raise PublishError("发布锁被外部替换")
            fcntl.flock(locked, fcntl.LOCK_EX | fcntl.LOCK_NB)
            fcntl.flock(root_lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.unchanged()
            if self.state_snapshot is None:
                with blocked_signals():
                    self.write_state(replace=False)
            with blocked_signals():
                self.assert_public_current()
                created_public = self.public_snapshot is None
                if created_public:
                    self.public.mkdir(mode=0o755)
                check_path(self.public, directory=True, uid=self.uid)
                self.public_snapshot = directory_identity(self.public)
                if created_public:
                    self.write_state()
            releases = self.public / "releases"
            with blocked_signals():
                self.assert_public_current()
                created_releases = self.releases_snapshot is None
                if created_releases:
                    releases.mkdir(mode=0o755)
                check_path(releases, directory=True, uid=self.uid)
                self.releases_snapshot = directory_identity(releases)
                if created_releases:
                    self.write_state()
            destination = releases / self.release
            if destination.is_symlink() or destination.resolve() != destination:
                raise PublishError("不可变发布目标路径不安全")
            if destination.exists():
                check_path(destination, directory=True, uid=self.uid)
                existing_manifest, existing_files = bundle_inventory(destination)
                if existing_manifest != self.manifest or existing_files != self.files:
                    raise PublishError("不可变发布编号已被不同内容使用")
                for name in existing_files:
                    check_path(destination / name, uid=self.uid)
            else:
                self.stage = self.sites / (".relay-mirror-stage-" + uuid.uuid4().hex)
                self.stage.mkdir(mode=0o700)
                for name, checksum in self.files.items():
                    target = self.stage / name
                    target.parent.mkdir(mode=0o755, parents=True, exist_ok=True)
                    shutil.copyfile(self.bundle / name, target)
                    target.chmod(0o644)
                    if sha_file(target) != checksum:
                        raise PublishError("复制后的发布文件摘要不匹配")
                self.stage.chmod(0o755)
                check_path(self.stage, directory=True, uid=self.uid)
                self.assert_public_current()
                if destination.exists() or destination.is_symlink() or destination.resolve() != destination:
                    raise PublishError("发布目标在复制期间出现，拒绝覆盖")
                os.rename(self.stage, destination)
                self.stage = None
            entry = self.public / "install.sh"
            if entry.exists() or entry.is_symlink():
                check_path(entry, uid=self.uid)
            previous_entry = entry.read_bytes() if entry.exists() else None
            try:
                self.unchanged()
                if not self.fragment.exists():
                    with blocked_signals():
                        atomic_write(self.fragment, FRAGMENT.encode(), replace=False)
                        self.fragment_snapshot = snapshot(self.fragment)
                        self.added_fragment = True
                self.command(["docker", "exec", self.container, "caddy", "validate", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"])
                self.unchanged()
                self.reloaded = True
                self.command(["docker", "exec", self.container, "caddy", "reload", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"])
                for name in ("mirror-manifest.json", "install.sh"):
                    body = self.probe("releases/" + self.release + "/" + name).encode()
                    if hashlib.sha256(body).hexdigest() != self.files[name]:
                        raise PublishError("HTTPS 读取的发布文件摘要不匹配")
                self.unchanged()
                with blocked_signals():
                    atomic_write(self.public / "install.sh", (self.bundle / "install.sh").read_bytes())
                    self.entry_snapshot = snapshot(self.public / "install.sh")
                if hashlib.sha256(self.probe("install.sh").encode()).hexdigest() != self.files["install.sh"]:
                    raise PublishError("最新安装入口 HTTPS 校验失败")
                self.unchanged()
                with blocked_signals():
                    self.write_state(complete=True)
                    self.committed = True
            except BaseException:
                if self.committed:
                    return plan
                with cancellation_handlers(ignore=True):
                    self.rollback_entry_and_route(entry, previous_entry)
                raise
        return plan

    def rollback_entry_and_route(self, entry, previous_entry):
        config_unchanged = True
        try:
            self.unchanged()
        except PublishError:
            config_unchanged = False
        # Never follow or write into a replaced public directory during rollback.
        self.assert_public_current()
        current_entry = snapshot(entry) if entry.exists() or entry.is_symlink() else None
        if current_entry != self.entry_snapshot:
            raise PublishError("安装入口被外部修改，拒绝覆盖；请检查发布状态")
        if previous_entry is not None:
            atomic_write(entry, previous_entry)
        elif entry.exists():
            if entry.resolve() != entry or entry.is_symlink() or sha_file(entry) != self.files["install.sh"]:
                raise PublishError("最新入口被外部修改，拒绝覆盖")
            entry.unlink()
        if self.added_fragment:
            if self.fragment.resolve() != self.fragment or snapshot(self.fragment) != self.fragment_snapshot:
                raise PublishError("托管路由被替换，拒绝清理")
            self.fragment.unlink()
        if self.reloaded:
            if not config_unchanged:
                raise PublishError("原有配置在发布期间变化；托管文件已撤回，请人工核对运行配置")
            self.command(["docker", "exec", self.container, "caddy", "reload", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bundle", type=Path, required=True)
    parser.add_argument("--base-url", required=True)
    parser.add_argument("--container", required=True)
    parser.add_argument("--state-dir", type=Path, default=Path("/var/lib/claude-remote-relay-mirror"))
    parser.add_argument("--apply", action="store_true", help="完成校验后发布并平滑重载；默认只读预览")
    args = parser.parse_args()
    if os.getuid() != 0:
        raise PublishError("服务器发布需要 root 权限")
    with cancellation_handlers():
        publisher = Publisher(args.bundle, args.base_url, args.container, state_dir=args.state_dir)
        print(json.dumps(publisher.apply() if args.apply else publisher.plan(), ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except Cancelled as error:
        print("镜像发布已中断；本次未提交的入口与路由已撤回。", file=sys.stderr)
        sys.exit(128 + error.signum)
    except (PublishError, OSError, ValueError, subprocess.TimeoutExpired) as error:
        print("镜像发布失败：" + (str(error) if isinstance(error, PublishError) else "本机操作失败，未输出私有诊断"), file=sys.stderr)
        sys.exit(1)
