#!/usr/bin/env python3
"""Verify pinned HTTPS Docker-save bundles before importing official Relay images.

No Docker daemon configuration is changed. Callers must obtain operator consent
before calling acquire_images; argument validation alone performs no I/O.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import signal
import subprocess
import sys
import tarfile
import tempfile
from urllib.parse import urlsplit

MANIFEST_LIMIT = 64 * 1024
ARCHIVE_LIMIT = 2 * 1024 ** 3
METADATA_LIMIT = 4 * 1024 * 1024
EXPANDED_LIMIT = 16 * 1024 ** 3
RELAY_VERSION = "0.1.1"
TAGS = {"relay": ["ghcr.io/xuzihan0823/claude-remote-relay:0.1.1",
                  "ghcr.io/xuzihan0823/claude-remote-relay:latest"], "caddy": ["caddy:2"]}
ARCHES = {"amd64": "amd64", "x86_64": "amd64", "arm64": "arm64", "aarch64": "arm64"}
HEX = re.compile(r"[0-9a-f]{64}")
IMAGE_MANIFEST_TYPES = {"application/vnd.oci.image.manifest.v1+json", "application/vnd.docker.distribution.manifest.v2+json"}
INDEX_TYPES = {"application/vnd.oci.image.index.v1+json", "application/vnd.docker.distribution.manifest.list.v2+json"}
ATTESTATION_TYPES = {"application/vnd.docker.attestation.manifest.v1+json"}


class ImageBundleError(Exception):
    """Only static, safe messages belong in this exception."""


def validate_settings(base_url: str, manifest_sha256: str) -> str:
    if not isinstance(base_url, str) or len(base_url) > 2048 or any(ord(c) <= 32 or ord(c) == 127 for c in base_url):
        raise ImageBundleError("镜像站地址必须是有效 HTTPS URL")
    try:
        url = urlsplit(base_url)
        port = url.port
    except ValueError:
        raise ImageBundleError("镜像站地址必须是有效 HTTPS URL") from None
    if (url.scheme != "https" or not url.hostname or url.username is not None or url.password is not None
            or "?" in base_url or "#" in base_url or "\\" in base_url
            or (port is not None and not 1 <= port <= 65535)
            or re.search(r"[^A-Za-z0-9.\-:\[\]]", url.netloc)
            or re.search(r"[^A-Za-z0-9/_~.\-]", url.path)
            or any(part in (".", "..") for part in url.path.split("/"))):
        raise ImageBundleError("镜像站地址必须使用 HTTPS，且不含凭据、查询、片段或不安全路径")
    if not isinstance(manifest_sha256, str) or not HEX.fullmatch(manifest_sha256):
        raise ImageBundleError("镜像清单 SHA-256 必须是 64 位小写十六进制")
    return base_url.rstrip("/")


def _json(data: bytes):
    def unique(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ImageBundleError("镜像元数据包含重复字段")
            result[key] = value
        return result
    try:
        return json.loads(data.decode("utf-8"), object_pairs_hook=unique,
                          parse_constant=lambda _value: (_ for _ in ()).throw(ValueError()))
    except (ValueError, UnicodeError, RecursionError):
        raise ImageBundleError("镜像元数据不是有效 UTF-8 JSON") from None


def validate_manifest(data: bytes) -> dict:
    if len(data) > MANIFEST_LIMIT:
        raise ImageBundleError("镜像清单超过大小上限")
    value = _json(data)
    if (not isinstance(value, dict) or set(value) != {"schema", "release", "relay_version", "images"}
            or type(value["schema"]) is not int or value["schema"] != 1
            or not isinstance(value["release"], str)
            or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}", value["release"])
            or value["release"] in (".", "..") or value["relay_version"] != RELAY_VERSION
            or not isinstance(value["images"], dict) or set(value["images"]) != {"amd64", "arm64"}):
        raise ImageBundleError("镜像清单 schema、版本或架构不匹配")
    for arch, components in value["images"].items():
        if not isinstance(components, dict) or set(components) != set(TAGS):
            raise ImageBundleError("镜像清单缺少官方组件")
        for component, entry in components.items():
            if (not isinstance(entry, dict) or set(entry) != {"file", "sha256", "size", "id", "tags"}
                    or entry["file"] != f"images/{component}-linux-{arch}.tar.gz"
                    or not isinstance(entry["sha256"], str) or not HEX.fullmatch(entry["sha256"])
                    or type(entry["size"]) is not int or not 0 < entry["size"] <= ARCHIVE_LIMIT
                    or not isinstance(entry["id"], str) or not re.fullmatch(r"sha256:[0-9a-f]{64}", entry["id"])
                    or entry["tags"] != TAGS[component]):
                raise ImageBundleError("镜像清单文件、摘要、大小或官方标签不匹配")
    if json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8") != data:
        raise ImageBundleError("镜像清单不是 canonical UTF-8 JSON")
    return value


def _run(runner, argv, timeout=30):
    try:
        return runner.run(argv, timeout=timeout)
    except Exception:
        raise ImageBundleError("镜像下载或本机 Docker 命令失败（诊断内容已隐藏）") from None


def resolve_docker_endpoint(runner) -> str:
    # Match Docker CLI precedence: explicit context > host > current context.
    context = os.environ.get("DOCKER_CONTEXT", "")
    host = os.environ.get("DOCKER_HOST", "")
    if host and not context:
        endpoint = host
    else:
        args = ["docker", "context", "inspect"] + ([context] if context else [])
        contexts = _json(_run(runner, args).encode())
        try:
            endpoint = contexts[0]["Endpoints"]["docker"]["Host"] if len(contexts) == 1 else ""
        except (TypeError, KeyError, IndexError):
            raise ImageBundleError("无法确定本机 Docker context") from None
    if (not isinstance(endpoint, str) or not re.fullmatch(r"unix:///[^\s\x00-\x1f\x7f]+", endpoint)
            or any(part in (".", "..") for part in endpoint[7:].split("/"))):
        raise ImageBundleError("镜像导入只支持本机 Unix socket Docker")
    return endpoint


def _docker(runner) -> tuple[list[str], str]:
    command = ["docker", "--host", resolve_docker_endpoint(runner)]
    info = _json(_run(runner, command + ["info", "--format", "{{json .}}" ]).encode())
    if not isinstance(info, dict) or info.get("OSType") != "linux" or info.get("Architecture") not in ARCHES:
        raise ImageBundleError("Docker daemon 必须是受支持的 Linux amd64 或 arm64")
    return command, ARCHES[info["Architecture"]]


def _matches(runner, docker, entry, arch, *, required=False, alternatives=()):
    accepted = {entry["id"], *alternatives}
    observed = None
    for tag in entry["tags"]:
        try:
            images = _json(_run(runner, docker + ["image", "inspect", tag]).encode())
        except ImageBundleError:
            if required:
                raise ImageBundleError("导入后的官方镜像标签不可读取") from None
            return None
        if not isinstance(images, list) or len(images) != 1 or not isinstance(images[0], dict):
            if required:
                raise ImageBundleError("导入后的镜像 ID、标签或架构不匹配")
            return None
        image = images[0]
        identifier = image.get("Id")
        descriptor = image.get("Descriptor")
        descriptor_digest = descriptor.get("digest") if isinstance(descriptor, dict) else None
        if (not isinstance(identifier, str) or image.get("Os") != "linux" or image.get("Architecture") != arch
                or (identifier not in accepted and descriptor_digest not in accepted)):
            if required:
                raise ImageBundleError("导入后的镜像 ID、标签或架构不匹配")
            return None
        if observed is None:
            observed = identifier
        elif identifier != observed:
            if required:
                raise ImageBundleError("导入后的镜像 ID、标签或架构不匹配")
            return None
    return observed


def _download(runner, url, target, limit, seconds):
    # Disable curlrc and redirects; TLS verification stays enabled. Proxy settings
    # are the operator's choice, never guessed or persisted in Docker settings.
    _run(runner, ["curl", "-q", "--fail", "--silent", "--show-error", "--proto", "=https",
                  "--connect-timeout", "5", "--max-time", str(seconds), "--retry", "0",
                  "--max-filesize", str(limit), "--output", str(target), "--url", url], timeout=seconds + 5)
    if not target.is_file() or target.is_symlink() or target.stat().st_size > limit:
        raise ImageBundleError("镜像下载大小超过上限或文件缺失")


def _sha(path):
    value = hashlib.sha256()
    with path.open("rb") as source:
        for block in iter(lambda: source.read(1024 * 1024), b""):
            value.update(block)
    return value.hexdigest()


def _path(name):
    if (not isinstance(name, str) or not name or not re.fullmatch(r"[A-Za-z0-9_./-]+", name)
            or name.startswith("/") or "\\" in name
            or any(ord(c) < 32 or ord(c) == 127 for c in name)
            or any(part in ("", ".", "..") for part in name.rstrip("/").split("/"))
            or str(PurePosixPath(name)) != name.rstrip("/")):
        raise ImageBundleError("镜像归档含不安全路径")
    return name.rstrip("/")


def validate_archive(path: Path, entry: dict, arch: str) -> None:
    """Stream Docker-save metadata and hash config; never extract layers to disk."""
    metadata = {}
    members = set()
    files = set()
    total = 0
    try:
        with tarfile.open(path, "r|gz") as archive:
            for member in archive:
                name = _path(member.name)
                if name in members or member.type not in (tarfile.REGTYPE, tarfile.AREGTYPE, tarfile.DIRTYPE):
                    raise ImageBundleError("镜像归档含重复路径、链接或特殊文件")
                members.add(name)
                total += member.size
                if len(members) > 100000 or total > EXPANDED_LIMIT:
                    raise ImageBundleError("镜像归档解压大小或条目数超过上限")
                if member.isdir():
                    continue
                files.add(name)
                # Docker save metadata is small; layers are skipped by tarfile's
                # streaming reader without materializing their payload in memory.
                if (name in ("manifest.json", "repositories", "index.json", "oci-layout")
                        or name.endswith(".json") or name.startswith("blobs/sha256/")) and member.size <= METADATA_LIMIT:
                    source = archive.extractfile(member)
                    metadata[name] = source.read(METADATA_LIMIT + 1)
                    if sum(map(len, metadata.values())) > 16 * METADATA_LIMIT:
                        raise ImageBundleError("镜像归档元数据超过上限")
        manifest = _json(metadata.get("manifest.json", b""))
        if not isinstance(manifest, list) or len(manifest) != 1 or not isinstance(manifest[0], dict):
            raise ImageBundleError("镜像归档必须仅含一个 Docker image")
        image = manifest[0]
        if (set(image) - {"Config", "RepoTags", "Layers", "LayerSources"}
                or not {"Config", "RepoTags", "Layers"} <= set(image)
                or image.get("LayerSources") not in (None, {})):
            raise ImageBundleError("镜像归档 manifest 结构或外部 layer source 不受支持")
        if not isinstance(image["RepoTags"], list) or sorted(image["RepoTags"]) != sorted(entry["tags"]):
            raise ImageBundleError("镜像归档包含非预期标签")
        config_path = _path(image["Config"])
        if (not isinstance(image["Layers"], list) or not image["Layers"]
                or any(not isinstance(layer, str) for layer in image["Layers"])):
            raise ImageBundleError("镜像归档 layers 无效")
        layers = [_path(layer) for layer in image["Layers"]]
        if config_path not in metadata or any(layer not in files for layer in layers) or len(set(layers)) != len(layers):
            raise ImageBundleError("镜像归档缺少 config 或 layer")
        config_data = metadata[config_path]
        config_digest = "sha256:" + hashlib.sha256(config_data).hexdigest()
        config = _json(config_data)
        if not isinstance(config, dict) or config.get("os") != "linux" or config.get("architecture") != arch:
            raise ImageBundleError("镜像归档 config 的系统或架构不匹配")
        # The manifest id is the platform image-manifest digest reported by the
        # containerd image store. Classic stores report this config digest
        # instead, so acquire_images accepts either after this check.
        if "index.json" not in members:
            raise ImageBundleError("镜像归档缺少 OCI index，无法核对 image manifest 摘要")
        _validate_oci(metadata, entry, config_digest, config_path, layers, arch)
        if "repositories" in members:
            repositories = _json(metadata["repositories"])
            allowed = {}
            for tag in entry["tags"]:
                repository, version = tag.rsplit(":", 1)
                allowed.setdefault(repository, set()).add(version)
            if (not isinstance(repositories, dict) or set(repositories) != set(allowed)
                    or any(not isinstance(tags, dict) or set(tags) != allowed[repo]
                           or any(not isinstance(identifier, str) or not HEX.fullmatch(identifier) for identifier in tags.values())
                           for repo, tags in repositories.items())):
                raise ImageBundleError("镜像归档 repositories 包含非预期标签")
    except ImageBundleError:
        raise
    except (OSError, tarfile.TarError, EOFError, ValueError, TypeError, KeyError, AttributeError, RecursionError):
        raise ImageBundleError("镜像归档损坏或元数据不受支持") from None

    return config_digest


def _validate_oci(metadata, entry, config_digest, config_path, layers, arch):
    expected_manifest = entry["id"]
    allowed_names = set(entry["tags"])
    if entry["tags"] == TAGS["caddy"]:
        allowed_names.add("docker.io/library/caddy:2")
    visited = 0
    image_digests = set()
    artifacts = 0

    def annotations(value):
        labels = value.get("annotations", {})
        if not isinstance(labels, dict):
            raise ImageBundleError("镜像归档 OCI annotations 无效")
        name = labels.get("io.containerd.image.name")
        reference = labels.get("org.opencontainers.image.ref.name")
        if name is not None and name not in allowed_names:
            raise ImageBundleError("镜像归档 OCI 标签不匹配")
        # Docker save can pair a full containerd name with its bare tag in the
        # OCI ref annotation. A bare ref on its own must not introduce a tag.
        if (reference is not None and reference not in allowed_names
                and not (isinstance(name, str) and reference == name.rsplit(":", 1)[1])):
            raise ImageBundleError("镜像归档 OCI 标签不匹配")

    def descriptor(value, depth=0):
        nonlocal visited, image_digests, artifacts
        visited += 1
        if (not isinstance(value, dict) or visited > 24 or depth > 4 or "urls" in value
                or value.get("mediaType") not in INDEX_TYPES | IMAGE_MANIFEST_TYPES):
            raise ImageBundleError("镜像归档 OCI descriptor 不受支持")
        platform = value.get("platform")
        if platform is not None and (not isinstance(platform, dict) or platform.get("os") != "linux"
                                     or platform.get("architecture") != arch):
            raise ImageBundleError("镜像归档 OCI 架构不匹配")
        digest = value.get("digest", "")
        if not isinstance(digest, str) or not re.fullmatch(r"sha256:[0-9a-f]{64}", digest):
            raise ImageBundleError("镜像归档 OCI digest 无效")
        data = metadata.get("blobs/sha256/" + digest[7:])
        if (data is None or hashlib.sha256(data).hexdigest() != digest[7:]
                or type(value.get("size")) is not int or value["size"] != len(data)):
            raise ImageBundleError("镜像归档 OCI manifest 摘要不匹配")
        manifest = _json(data)
        if value["mediaType"] in INDEX_TYPES:
            if not isinstance(manifest, dict) or manifest.get("schemaVersion") != 2:
                raise ImageBundleError("镜像归档 OCI index 无效或嵌套过深")
            annotations(manifest)
            pending = manifest.get("manifests")
            if not isinstance(pending, list) or not 1 <= len(pending) <= 6:
                raise ImageBundleError("镜像归档 OCI index 含非预期 image")
            for item in pending:
                descriptor(item, depth + 1)
            return
        if not isinstance(manifest, dict) or manifest.get("schemaVersion") != 2:
            raise ImageBundleError("镜像归档 OCI image manifest 无效")
        annotations(value)
        annotations(manifest)
        labels = value.get("annotations") if isinstance(value.get("annotations"), dict) else {}
        attached = value.get("artifactType") is not None or labels.get("io.containerd.manifest.subject") is not None
        if attached:
            # Buildx attaches in-toto/SBOM evidence as artifact manifests beside
            # the image. They carry no image config or layers; the digest/size
            # checks above still cover their blobs. Bound the count and require
            # every subject link to name the expected image manifest.
            artifact_type = value.get("artifactType") or manifest.get("artifactType")
            if artifact_type is not None and artifact_type not in ATTESTATION_TYPES:
                raise ImageBundleError("镜像归档 OCI 附加 manifest 不受支持")
            links = [labels.get("io.containerd.manifest.subject"), (manifest.get("subject") or {}).get("digest")
                     if isinstance(manifest.get("subject"), dict) else None]
            if any(link is not None and link != expected_manifest for link in links):
                raise ImageBundleError("镜像归档 OCI 附加 manifest 归属不匹配")
            if not isinstance(manifest.get("config"), dict) or not isinstance(manifest.get("layers"), list):
                raise ImageBundleError("镜像归档 OCI 附加 manifest 无效")
            artifacts += 1
            if artifacts > 2:
                raise ImageBundleError("镜像归档 OCI 附加 manifest 超过上限")
            return
        if digest != expected_manifest:
            raise ImageBundleError("镜像归档 OCI 指向非预期 image manifest")
        config = manifest.get("config", {})
        if (not isinstance(config, dict) or config.get("digest") != config_digest or "urls" in config
                or config_path != "blobs/sha256/" + config_digest[7:]):
            raise ImageBundleError("镜像归档 OCI 指向非预期 config")
        references = manifest.get("layers")
        if (not isinstance(references, list) or len(references) != len(layers)
                or any(not isinstance(item, dict) or "urls" in item or not isinstance(item.get("digest"), str)
                       or not re.fullmatch(r"sha256:[0-9a-f]{64}", item["digest"]) for item in references)
                or ["blobs/sha256/" + item["digest"][7:] for item in references] != layers):
            raise ImageBundleError("镜像归档 OCI layers 不匹配")
        image_digests.add(digest)

    index = _json(metadata.get("index.json", b""))
    if not isinstance(index, dict) or type(index.get("schemaVersion")) is not int or index["schemaVersion"] != 2:
        raise ImageBundleError("镜像归档 OCI index 无效或嵌套过深")
    annotations(index)
    pending = index.get("manifests")
    if not isinstance(pending, list) or not 1 <= len(pending) <= 6:
        raise ImageBundleError("镜像归档 OCI index 含非预期 image")
    for item in pending:
        descriptor(item)
    if len(image_digests) != 1:
        raise ImageBundleError("镜像归档 OCI index 含非预期 image")


def acquire_images(runner, base_url, manifest_sha256, components=("relay",), output=print) -> dict[str, str]:
    base_url = validate_settings(base_url, manifest_sha256)
    if (not isinstance(components, (tuple, list)) or not components
            or any(not isinstance(component, str) or component not in TAGS for component in components)
            or len(set(components)) != len(components)):
        raise ImageBundleError("镜像组件必须是 relay 或 caddy，且不得重复")
    docker, arch = _docker(runner)
    with tempfile.TemporaryDirectory(prefix="claude-remote-images-") as temporary:
        root = Path(temporary)
        root.chmod(0o700)
        manifest_path = root / "manifest.json"
        _download(runner, base_url + "/mirror-manifest.json", manifest_path, MANIFEST_LIMIT, 30)
        data = manifest_path.read_bytes()
        if hashlib.sha256(data).hexdigest() != manifest_sha256:
            raise ImageBundleError("镜像清单 SHA-256 不匹配，已停止")
        manifest = validate_manifest(data)
        result = {}
        for component in components:
            entry = manifest["images"][arch][component]
            matched = _matches(runner, docker, entry, arch)
            if matched:
                output("复用已核验的本机官方镜像缓存。")
            else:
                output("正在下载并校验官方镜像包（单包最长600秒）。")
                archive = root / (component + ".tar.gz")
                _download(runner, base_url + "/" + entry["file"], archive, entry["size"], 600)
                if archive.stat().st_size != entry["size"] or _sha(archive) != entry["sha256"]:
                    raise ImageBundleError("镜像包大小或 SHA-256 不匹配，未导入")
                config_digest = validate_archive(archive, entry, arch)
                _run(runner, docker + ["image", "load", "--input", str(archive)], timeout=180)
                matched = _matches(runner, docker, entry, arch, required=True, alternatives=(config_digest,))
                if matched is None:
                    raise ImageBundleError("导入后的镜像 ID、标签或架构不匹配")
                archive.unlink()
            result[component] = matched
        return result


class Runner:
    def run(self, argv, timeout=30, input_text=None):
        try:
            process = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                       stderr=subprocess.PIPE, text=True, start_new_session=True)
        except OSError:
            raise ImageBundleError("所需本机命令不可用") from None
        try:
            stdout, _stderr = process.communicate(timeout=timeout)
            if process.returncode:
                raise ImageBundleError("镜像下载或本机 Docker 命令失败（诊断内容已隐藏）")
            return stdout
        except BaseException:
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
            raise


def main(argv=None):
    parser = argparse.ArgumentParser(description="校验 HTTPS 镜像站的固定清单并导入官方 Docker 镜像。")
    parser.add_argument("--base-url", default=os.environ.get("RELAY_IMAGE_MIRROR_BASE", ""))
    parser.add_argument("--manifest-sha256", default=os.environ.get("RELAY_IMAGE_MIRROR_SHA256", ""))
    parser.add_argument("--components", default="relay")
    parser.add_argument("--validate-only", action="store_true")
    parser.add_argument("--docker-endpoint", action="store_true", help="只解析并校验当前 Docker CLI 的有效本机端点")
    args = parser.parse_args(argv)
    interrupted_signal = signal.SIGINT
    def interrupted(signum, _frame):
        nonlocal interrupted_signal
        interrupted_signal = signum
        raise KeyboardInterrupt()
    signals = [getattr(signal, name) for name in ("SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT") if hasattr(signal, name)]
    handlers = {sig: signal.signal(sig, interrupted) for sig in signals}
    try:
        validate_settings(args.base_url, args.manifest_sha256)
        if args.docker_endpoint:
            print(resolve_docker_endpoint(Runner()))
        elif not args.validate_only:
            acquire_images(Runner(), args.base_url, args.manifest_sha256, tuple(args.components.split(",")))
        return 0
    except ImageBundleError as error:
        print(str(error), file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("镜像导入已中断，临时文件已清理。", file=sys.stderr)
        return 128 + interrupted_signal
    except Exception:
        print("镜像导入失败（诊断内容已隐藏）。", file=sys.stderr)
        return 1
    finally:
        for sig, handler in handlers.items():
            signal.signal(sig, handler)


if __name__ == "__main__":
    sys.exit(main())
