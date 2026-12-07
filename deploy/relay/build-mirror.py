#!/usr/bin/env python3
"""Build immutable Relay download packages with Python 3.9+ and Docker.

images runs on isolated CI runners. assemble is offline and needs no daemon.
No Docker configuration, image environment, or raw command errors are printed.
"""
from __future__ import annotations

import argparse
import base64
import gzip
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import runpy
import shutil
import signal
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
from urllib.parse import urlsplit

ARCHES = ("amd64", "arm64")
COMPONENTS = ("relay", "caddy")
RELAY_VERSION = "0.1.1"
RELAY_IMAGE = "ghcr.io/xuzihan0823/claude-remote-relay"
PAYLOAD_FILES = ("install.sh", "auto-proxy.py", "image-bundle.py", "Caddyfile", "docker-compose.yml")
HEX = re.compile(r"[0-9a-f]{64}\Z")
IMAGE_ID = re.compile(r"sha256:[0-9a-f]{64}\Z")
RELEASE_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}\Z")
ENTRY_FIELDS = {"file", "sha256", "size", "id", "tags"}
IMAGE_MANIFEST_TYPES = {"application/vnd.oci.image.manifest.v1+json", "application/vnd.docker.distribution.manifest.v2+json"}
EVIDENCE_FIELDS = {"expectedImageId", "configDigest", "platform", "digests"}


class Failure(Exception):
    """Only safe, constant diagnostics may leave the build process."""


def canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("utf-8")


def strict_json(data):
    def pairs(items):
        result = {}
        for key, value in items:
            if key in result:
                raise Failure("duplicate JSON key")
            result[key] = value
        return result
    try:
        return json.loads(data, object_pairs_hook=pairs, parse_constant=lambda _: (_ for _ in ()).throw(Failure("invalid JSON number")))
    except (ValueError, UnicodeError) as error:
        raise Failure("invalid JSON") from error


def tags_for(component):
    return [RELAY_IMAGE + ":" + RELAY_VERSION, RELAY_IMAGE + ":latest"] if component == "relay" else ["caddy:2"]


def regular_file(path):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise Failure("expected an unlinked regular file")
    return info


def hash_file(path):
    regular_file(path)
    digest = hashlib.sha256()
    size = 0
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
            size += len(block)
    return digest.hexdigest(), size


def read_small(path, limit=4 * 1024 * 1024):
    if regular_file(path).st_size > limit:
        raise Failure("metadata exceeds size limit")
    return path.read_bytes()


def safe_relative(name):
    if not isinstance(name, str) or not name or "\\" in name or any(ord(c) < 32 for c in name):
        raise Failure("unsafe archive path")
    path = PurePosixPath(name)
    if path.is_absolute() or ".." in path.parts or str(path) != name.rstrip("/"):
        raise Failure("unsafe archive path")
    return path


def check_version(version):
    if version != RELAY_VERSION:
        raise Failure("only Relay 0.1.1 is supported by this schema")


def check_base_url(value, release):
    if not isinstance(release, str) or not RELEASE_ID.fullmatch(release) or release in (".", ".."):
        raise Failure("unsafe release id")
    if not isinstance(value, str) or not re.fullmatch(r"https://[A-Za-z0-9.:[\]-]+(?:/[A-Za-z0-9._~-]+)+", value):
        raise Failure("base URL must be a plain HTTPS release URL")
    try:
        url = urlsplit(value)
        port = url.port
        if (url.scheme != "https" or not url.hostname or url.username is not None or url.password is not None
                or url.query or url.fragment or port == 0 or url.path.split("/")[-1] != release
                or any(part in (".", "..") for part in url.path.split("/"))):
            raise Failure("invalid HTTPS release URL")
    except ValueError as error:
        raise Failure("invalid HTTPS release URL") from error
    return value


def prepare_output(output):
    output = Path(output)
    if output.is_symlink():
        raise Failure("output must not be a symlink")
    if output.exists():
        info = output.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or any(output.iterdir()):
            raise Failure("output must be an empty owned directory")
    else:
        output.mkdir(mode=0o700)
    return output.resolve()


def reap(process):
    # Always kill the group: its leader may already have exited with descendants
    # holding pipeline FDs. Never signal any process outside our own new session.
    def send(signum):
        try:
            os.killpg(process.pid, signum)
        except ProcessLookupError:
            pass
        except PermissionError:
            # macOS can report EPERM while a pipeline group leader is exiting,
            # even just before waitpid observes its exit. Allow that transition
            # a bounded grace period; denied cleanup of a live child still fails.
            try:
                process.wait(timeout=0.25)
            except subprocess.TimeoutExpired as error:
                raise Failure("cannot terminate an owned build process group") from error
    send(signal.SIGTERM)
    try:
        process.wait(timeout=2)
    except subprocess.TimeoutExpired:
        pass
    send(signal.SIGKILL)
    process.wait(timeout=3)


class Runner:
    def run(self, argv, timeout=60, label=None):
        # Disk-backed diagnostics avoid buffering Docker load/pull output in RAM.
        stage = f" at {label}" if label else ""
        with tempfile.TemporaryFile() as stdout, tempfile.TemporaryFile() as stderr:
            try:
                process = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=stdout, stderr=stderr, start_new_session=True)
            except OSError as error:
                raise Failure(f"required build command{stage} is unavailable") from error
            try:
                if process.wait(timeout=timeout):
                    raise Failure(f"build command failed{stage} (private diagnostics suppressed)")
                if stdout.tell() > 4 * 1024 * 1024:
                    raise Failure(f"build command metadata exceeds limit{stage}")
                stdout.seek(0)
                return stdout.read().decode("utf-8")
            except BaseException as error:
                reap(process)
                if isinstance(error, subprocess.TimeoutExpired):
                    raise Failure(f"build command timed out{stage}") from error
                raise

    def save(self, tags, output, platform, timeout=600):
        if platform not in ("linux/amd64", "linux/arm64"):
            raise Failure("unsupported Docker save platform")
        processes = []
        deadline = time.monotonic() + timeout
        with output.open("xb") as target, tempfile.TemporaryFile() as stderr:
            try:
                source = subprocess.Popen(["docker", "save", "--platform", platform, *tags], stdin=subprocess.DEVNULL,
                                          stdout=subprocess.PIPE, stderr=stderr, start_new_session=True)
                processes.append(source)
                try:
                    compressor = subprocess.Popen(["gzip", "-n", "-c"], stdin=source.stdout, stdout=target,
                                                  stderr=stderr, start_new_session=True)
                    processes.append(compressor)
                finally:
                    source.stdout.close()
                for process in processes:
                    if process.wait(timeout=max(0.001, deadline - time.monotonic())):
                        raise Failure("Docker save or gzip failed")
            except BaseException as error:
                cleanup_failed = False
                for process in processes:
                    try:
                        reap(process)
                    except (OSError, subprocess.TimeoutExpired, Failure):
                        cleanup_failed = True
                if cleanup_failed:
                    raise Failure("Docker archive pipeline process cleanup failed") from error
                if isinstance(error, (OSError, subprocess.TimeoutExpired)):
                    raise Failure("Docker archive pipeline failed or timed out") from error
                raise


def digest_evidence(value, component):
    prefixes = (RELAY_IMAGE,) if component == "relay" else ("caddy", "docker.io/library/caddy")
    if not isinstance(value, list) or not value or len(value) != len(set(value)):
        raise Failure("missing or duplicate source digest evidence")
    for item in value:
        if not isinstance(item, str) or not any(item.startswith(p + "@sha256:") and HEX.fullmatch(item[len(p) + 8:]) for p in prefixes):
            raise Failure("unexpected source image digest")


def inspect_image(runner, tag, arch, component):
    # Request only identity fields. Config.Env and other private runtime fields
    # are never emitted by Docker, retained, or printed by this builder.
    template = '{"Id":{{json .Id}},"Architecture":{{json .Architecture}},"Os":{{json .Os}},"RepoTags":{{json .RepoTags}},"RepoDigests":{{json .RepoDigests}}}'
    raw = strict_json(runner.run(["docker", "image", "inspect", "--platform", "linux/" + arch, "--format", template, tag],
                                 label=f"inspect {component}"))
    info = raw[0] if isinstance(raw, list) and len(raw) == 1 else raw
    if not isinstance(info, dict) or not IMAGE_ID.fullmatch(str(info.get("Id", ""))) or info.get("Architecture") != arch or info.get("Os") != "linux":
        raise Failure("Docker image identity or platform mismatch")
    digest_evidence(info.get("RepoDigests"), component)
    if not isinstance(info.get("RepoTags"), list) or not set(tags_for(component)).issubset(info["RepoTags"]):
        raise Failure("required Docker image tags are missing")
    return info


def inspect_archive(path, arch):
    """Read Docker-save metadata without extracting layers; return both identities."""
    manifest = None
    index = None
    blobs = {}
    seen = set()
    try:
        with tarfile.open(path, "r|gz") as archive:
            for member in archive:
                safe_relative(member.name)
                if member.name in seen or len(seen) >= 100000 or not (member.isfile() or member.isdir()):
                    raise Failure("duplicate, linked, or unsupported archive entry")
                seen.add(member.name)
                if member.isdir() or not (member.name in ("manifest.json", "index.json")
                                          or member.name.startswith("blobs/sha256/")):
                    continue
                # Layers are skipped by size; only Docker metadata is parsed.
                if not member.isfile() or member.size > 4 * 1024 * 1024:
                    continue
                data = archive.extractfile(member).read()
                if member.name == "manifest.json":
                    manifest = strict_json(data)
                elif member.name == "index.json":
                    index = strict_json(data)
                else:
                    blobs[member.name] = data
        if not isinstance(manifest, list) or len(manifest) != 1 or not isinstance(manifest[0], dict):
            raise Failure("archive must contain exactly one image")
        image = manifest[0]
        tags = image.get("RepoTags")
        config_name = image.get("Config")
        if (not isinstance(tags, list) or not tags or not all(isinstance(tag, str) for tag in tags)
                or not isinstance(config_name, str) or config_name not in blobs):
            raise Failure("archive image identity or tags mismatch")
        config_digest = "sha256:" + hashlib.sha256(blobs[config_name]).hexdigest()
        info = strict_json(blobs[config_name])
        if not isinstance(info, dict) or info.get("os") != "linux" or info.get("architecture") != arch:
            raise Failure("archive platform mismatch")
        if not isinstance(index, dict) or type(index.get("schemaVersion")) is not int or index["schemaVersion"] != 2:
            raise Failure("invalid Docker archive metadata")
        pending = index.get("manifests")
        if not isinstance(pending, list):
            raise Failure("invalid Docker archive metadata")
        digests = set()
        for descriptor in pending:
            if not isinstance(descriptor, dict) or descriptor.get("mediaType") not in IMAGE_MANIFEST_TYPES:
                raise Failure("unsupported archive manifest")
            labels = descriptor.get("annotations") if isinstance(descriptor.get("annotations"), dict) else {}
            if descriptor.get("artifactType") is not None or labels.get("io.containerd.manifest.subject") is not None:
                continue
            digest = descriptor.get("digest")
            if not isinstance(digest, str) or not IMAGE_ID.fullmatch(digest):
                raise Failure("invalid Docker archive metadata")
            digests.add(digest)
        if len(digests) != 1:
            raise Failure("archive image identity or tags mismatch")
        return {"id": digests.pop(), "configDigest": config_digest, "tags": tags}
    except (tarfile.TarError, EOFError, OSError) as error:
        raise Failure("invalid Docker archive") from error


def validate_archive(path, arch, entry):
    actual_sha, actual_size = hash_file(path)
    if (actual_sha, actual_size) != (entry["sha256"], entry["size"]):
        raise Failure("archive checksum or size mismatch")
    identity = inspect_archive(path, arch)
    if (identity["id"] != entry["id"] or identity["configDigest"] != entry["configDigest"]
            or identity["tags"] != entry["tags"]):
        raise Failure("archive image identity or tags mismatch")
    # Use the installer's own Docker/OCI graph validator too. A successful
    # build must never deliver an archive the pinned runtime would reject.
    # run_path loads this stdlib-only sibling without creating bytecode files.
    runtime = runpy.run_path(str(Path(__file__).resolve().with_name("image-bundle.py")), run_name="mirror_image_validator")
    try:
        config_digest = runtime["validate_archive"](path, entry, arch)
    except runtime["ImageBundleError"] as error:
        raise Failure("archive is incompatible with the pinned mirror runtime") from error
    if config_digest != entry["configDigest"]:
        raise Failure("archive config digest mismatch")


def build_images(arch, output, relay_version=RELAY_VERSION, runner=None):
    check_version(relay_version)
    if arch not in ARCHES:
        raise Failure("unsupported architecture")
    output = prepare_output(output)
    (output / "images").mkdir(mode=0o700)
    runner = runner or Runner()
    images = {}
    for component in COMPONENTS:
        tags = tags_for(component)
        runner.run(["docker", "pull", "--platform", "linux/" + arch, tags[0]], timeout=600, label=f"pull {component}")
        if component == "relay":
            runner.run(["docker", "tag", tags[0], tags[1]], label="tag relay")
        info = inspect_image(runner, tags[0], arch, component)
        file = f"images/{component}-linux-{arch}.tar.gz"
        archive = output / file
        # Docker's containerd store can retain an index with other variants;
        # select the platform again at save time rather than trusting pull alone.
        runner.save(tags, archive, "linux/" + arch)
        identity = inspect_archive(archive, arch)
        if identity["tags"] != tags:
            raise Failure("archive image identity or tags mismatch")
        if info["Id"] not in (identity["id"], identity["configDigest"]):
            raise Failure("Docker image ID differs from the saved archive")
        sha, size = hash_file(archive)
        entry = {"file": file, "sha256": sha, "size": size, "id": identity["id"], "tags": tags,
                 "expectedImageId": info["Id"], "configDigest": identity["configDigest"],
                 "platform": "linux/" + arch, "digests": sorted(info["RepoDigests"])}
        validate_archive(archive, arch, entry)
        # A real load round trip, even on the non-native architecture. Never run
        # arm64 containers on amd64 or claim that inspect exercised their runtime.
        runner.run(["docker", "load", "--input", str(archive)], timeout=600, label=f"load {component}")
        for tag in tags:
            loaded = inspect_image(runner, tag, arch, component)
            if loaded["Id"] not in (identity["id"], identity["configDigest"]):
                raise Failure("loaded image ID differs from saved image")
        images[component] = entry
    (output / "partial-metadata.json").write_bytes(canonical({"schema": 1, "arch": arch, "relay_version": RELAY_VERSION, "images": images}))
    return images


def validate_partial(folder):
    folder = Path(folder)
    if folder.is_symlink() or not folder.is_dir() or (folder / "images").is_symlink():
        raise Failure("artifact directories must not be symlinks")
    data = strict_json(read_small(folder / "partial-metadata.json"))
    if (not isinstance(data, dict) or set(data) != {"schema", "arch", "relay_version", "images"}
            or type(data["schema"]) is not int or data["schema"] != 1 or data["arch"] not in ARCHES
            or data["relay_version"] != RELAY_VERSION or not isinstance(data["images"], dict)
            or set(data["images"]) != set(COMPONENTS)):
        raise Failure("invalid partial metadata schema")
    arch = data["arch"]
    for component, entry in data["images"].items():
        if (not isinstance(entry, dict) or set(entry) != ENTRY_FIELDS | EVIDENCE_FIELDS
                or entry["file"] != f"images/{component}-linux-{arch}.tar.gz"
                or not isinstance(entry["sha256"], str) or not HEX.fullmatch(entry["sha256"])
                or type(entry["size"]) is not int or entry["size"] <= 0
                or not isinstance(entry["id"], str) or not IMAGE_ID.fullmatch(entry["id"])
                or not isinstance(entry["configDigest"], str) or not IMAGE_ID.fullmatch(entry["configDigest"])
                or entry["tags"] != tags_for(component)
                or entry["expectedImageId"] not in (entry["id"], entry["configDigest"])
                or entry["platform"] != "linux/" + arch):
            raise Failure("invalid image entry or build evidence")
        digest_evidence(entry["digests"], component)
        validate_archive(folder / entry["file"], arch, entry)
    return data


# Runs from a shell heredoc, so neither Python nor the installer can inherit or
# consume the curl script stream. The installer's /dev/tty interaction is intact.
WRAPPER_PYTHON = r'''
import base64, gzip, hashlib, json, os, shutil, signal, stat, subprocess, sys, tempfile
PAYLOAD = __PAYLOAD__
BASE = __BASE__
SHA = __SHA__
ALLOWED = __ALLOWED__
root = None
identity = None
child = None
cancelled = 0
tty_fd = None
foreground = None

def forward(signum, frame):
    global cancelled
    cancelled = signum
    if child is not None:
        try:
            os.killpg(child.pid, signum)
        except ProcessLookupError:
            pass
        except PermissionError:
            if child.poll() is None:
                raise

for signum in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
    signal.signal(signum, forward)
status = 1
try:
    if sys.version_info < (3, 9):
        raise RuntimeError("Python 3.9 or newer is required")
    data = json.loads(gzip.decompress(base64.b64decode(PAYLOAD, validate=True)))
    if not isinstance(data, dict) or set(data) != set(ALLOWED):
        raise RuntimeError("invalid installer payload")
    root = tempfile.mkdtemp(prefix="claude-remote-mirror-", dir="/tmp")
    identity = os.lstat(root)
    os.chmod(root, 0o700)
    for name in ALLOWED:
        if '/' in name or '\\' in name or name in ('.', '..'):
            raise RuntimeError("unsafe payload name")
        content = base64.b64decode(data[name], validate=True)
        with open(os.path.join(root, name), 'xb') as stream:
            stream.write(content)
        os.chmod(os.path.join(root, name), 0o600)
    if cancelled:
        status = 128 + cancelled
    else:
        env = dict(os.environ, RELAY_IMAGE_MIRROR_BASE=BASE, RELAY_IMAGE_MIRROR_SHA256=SHA)
        try:
            tty_fd = os.open('/dev/tty', os.O_RDWR | os.O_NOCTTY)
            foreground = os.tcgetpgrp(tty_fd)
            if foreground != os.getpgrp():
                os.close(tty_fd)
                tty_fd = None
        except OSError:
            if tty_fd is not None:
                os.close(tty_fd)
                tty_fd = None
        # setpgrp keeps the controlling terminal; setsid would silently disable
        # the original installer's no-argument /dev/tty prompts.
        child = subprocess.Popen(['bash', os.path.join(root, 'install.sh'), *sys.argv[1:]],
                                 stdin=subprocess.DEVNULL, env=env, preexec_fn=os.setpgrp)
        if tty_fd is not None:
            signal.signal(signal.SIGTTOU, signal.SIG_IGN)
            try:
                os.tcsetpgrp(tty_fd, child.pid)
                # Resume a child that reached its TTY read before the handoff.
                os.killpg(child.pid, signal.SIGCONT)
            except OSError:
                if child.poll() is None:
                    raise
        # A signal between the cancellation check and Popen must still reach the
        # installer; cleanup waits for its own rollback/signal traps to finish.
        if cancelled:
            forward(cancelled, None)
        status = child.wait()
        if status < 0:
            status = 128 - status
except Exception:
    print('Relay mirror installer could not start safely.', file=sys.stderr)
    status = 1
    if child is not None:
        # An unexpected supervisor error must still let the installer complete
        # its TERM rollback before removing the scripts that rollback may use.
        if child.poll() is None:
            forward(signal.SIGTERM, None)
        child.wait()
finally:
    if tty_fd is not None:
        try:
            if child is not None and os.tcgetpgrp(tty_fd) == child.pid:
                os.tcsetpgrp(tty_fd, foreground)
        except OSError:
            pass
        os.close(tty_fd)
    if root is not None and identity is not None:
        try:
            current = os.lstat(root)
            if (stat.S_ISDIR(current.st_mode) and current.st_uid == os.getuid()
                    and (current.st_dev, current.st_ino) == (identity.st_dev, identity.st_ino)):
                shutil.rmtree(root)
        except FileNotFoundError:
            pass
        except OSError:
            print('Relay mirror temporary directory cleanup failed.', file=sys.stderr)
            if status == 0:
                status = 1
sys.exit(status)
'''


def make_wrapper(source_dir, base_url, manifest_sha):
    source_dir = Path(source_dir)
    if source_dir.is_symlink() or not source_dir.is_dir():
        raise Failure("source directory must not be a symlink")
    payload = {name: base64.b64encode(read_small(source_dir / name)).decode("ascii") for name in PAYLOAD_FILES}
    encoded = base64.b64encode(gzip.compress(canonical(payload), mtime=0)).decode("ascii")
    code = (WRAPPER_PYTHON.replace("__PAYLOAD__", repr(encoded)).replace("__BASE__", repr(base_url))
            .replace("__SHA__", repr(manifest_sha)).replace("__ALLOWED__", repr(PAYLOAD_FILES)))
    return "#!/usr/bin/env bash\n# Immutable Relay download entry; Python payload never reads curl stdin.\nexec python3 - \"$@\" <<'RELAY_MIRROR_PAYLOAD_PY'\n" + code + "\nRELAY_MIRROR_PAYLOAD_PY\n"


def assemble(artifacts, output, base_url, release, source_dir=None):
    check_base_url(base_url, release)
    if len(artifacts) != 2:
        raise Failure("exactly two architecture artifacts are required")
    validated = {}
    for folder in artifacts:
        metadata = validate_partial(folder)
        arch = metadata["arch"]
        if arch in validated:
            raise Failure("duplicate artifact architecture")
        validated[arch] = (Path(folder), metadata)
    if set(validated) != set(ARCHES):
        raise Failure("both architectures are required")
    images = {arch: {component: {key: entry[key] for key in ENTRY_FIELDS}
                    for component, entry in validated[arch][1]["images"].items()} for arch in ARCHES}
    manifest = canonical({"schema": 1, "release": release, "relay_version": RELAY_VERSION, "images": images})
    wrapper = make_wrapper(source_dir or Path(__file__).resolve().parent, base_url, hashlib.sha256(manifest).hexdigest())
    output = prepare_output(output)
    (output / "images").mkdir(mode=0o700)
    for arch in ARCHES:
        folder, metadata = validated[arch]
        for entry in metadata["images"].values():
            target = output / entry["file"]
            with (folder / entry["file"]).open("rb") as src, target.open("xb") as dst:
                shutil.copyfileobj(src, dst, length=1024 * 1024)
            # Detect changed input bytes during the copy as well as before it.
            if hash_file(target) != (entry["sha256"], entry["size"]):
                raise Failure("archive changed while assembling")
    (output / "mirror-manifest.json").write_bytes(manifest)
    (output / "install.sh").write_text(wrapper, encoding="utf-8")
    (output / "install.sh").chmod(0o755)
    return output


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    images = commands.add_parser("images", help="pull, verify, save, and load one architecture on CI")
    images.add_argument("--arch", choices=ARCHES, required=True)
    images.add_argument("--output", type=Path, required=True)
    images.add_argument("--relay-version", default=RELAY_VERSION)
    package = commands.add_parser("assemble", help="assemble two verified artifacts offline")
    package.add_argument("--artifacts", type=Path, nargs=2, required=True)
    package.add_argument("--output", type=Path, required=True)
    package.add_argument("--base-url", required=True)
    package.add_argument("--release", required=True)
    args = parser.parse_args()
    def interrupted(signum, frame):
        raise KeyboardInterrupt
    for signum in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(signum, interrupted)
    try:
        if args.command == "images":
            build_images(args.arch, args.output, args.relay_version)
        else:
            assemble(args.artifacts, args.output, args.base_url, args.release)
        print("Relay mirror package stage completed.")
        return 0
    except KeyboardInterrupt:
        print("Relay mirror build interrupted.", file=sys.stderr)
        return 130
    except (Failure, OSError, ValueError, TypeError, KeyError) as error:
        detail = str(error) if isinstance(error, Failure) and error.args else "unexpected validation error"
        print(f"Relay mirror build failed: {detail} (private diagnostics suppressed).", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
