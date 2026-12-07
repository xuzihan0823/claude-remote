#!/usr/bin/env python3
"""Offline fixtures: no Docker daemon, network, or privileged install paths."""
import copy
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tarfile
import tempfile
import time

sys.dont_write_bytecode = True
ROOT = Path(__file__).resolve().parents[4]
spec = importlib.util.spec_from_file_location("mirror_builder", ROOT / "deploy/relay/build-mirror.py")
builder = importlib.util.module_from_spec(spec)
spec.loader.exec_module(builder)


LAYER = b"\0" * 10240


def image_config(arch):
    return builder.canonical({"architecture": arch, "os": "linux", "rootfs": {
        "type": "layers", "diff_ids": ["sha256:" + hashlib.sha256(LAYER).hexdigest()]}})


IMAGE_MANIFEST = "application/vnd.oci.image.manifest.v1+json"
CONFIG_MEDIA = "application/vnd.oci.image.config.v1+json"
LAYER_MEDIA = "application/vnd.oci.image.layer.v1.tar+gzip"


def image_files(arch, tags):
    """Build a Docker-29-style save: manifest.json plus OCI index and blobs."""
    config = image_config(arch)
    config_digest = "sha256:" + hashlib.sha256(config).hexdigest()
    layer_digest = "sha256:" + hashlib.sha256(LAYER).hexdigest()
    image = {"schemaVersion": 2, "mediaType": IMAGE_MANIFEST,
             "config": {"mediaType": CONFIG_MEDIA, "digest": config_digest, "size": len(config)},
             "layers": [{"mediaType": LAYER_MEDIA, "digest": layer_digest, "size": len(LAYER)}]}
    body = builder.canonical(image)
    manifest_digest = "sha256:" + hashlib.sha256(body).hexdigest()
    config_path = "blobs/sha256/" + config_digest[7:]
    layer_path = "blobs/sha256/" + layer_digest[7:]
    files = {
        config_path: config,
        layer_path: LAYER,
        "blobs/sha256/" + manifest_digest[7:]: body,
        "manifest.json": builder.canonical([{"Config": config_path, "RepoTags": list(tags), "Layers": [layer_path]}]),
        "oci-layout": builder.canonical({"imageLayoutVersion": "1.0.0"}),
    }
    descriptors = []
    for tag in tags:
        full = "docker.io/library/" + tag if tag == "caddy:2" else tag
        descriptors.append({"mediaType": IMAGE_MANIFEST, "digest": manifest_digest, "size": len(body),
                            "platform": {"architecture": arch, "os": "linux"},
                            "annotations": {"io.containerd.image.name": full,
                                            "org.opencontainers.image.ref.name": tag.rsplit(":", 1)[1]}})
    files["index.json"] = builder.canonical({"schemaVersion": 2, "mediaType": "application/vnd.oci.image.index.v1+json",
                                             "manifests": descriptors})
    return files, config_digest, manifest_digest


def archive(path, arch, tags):
    files, config_digest, manifest_digest = image_files(arch, tags)
    path.parent.mkdir(parents=True, exist_ok=True)
    with tarfile.open(path, "w:gz") as tar:
        for name, data in files.items():
            entry = tarfile.TarInfo(name)
            entry.size = len(data)
            tar.addfile(entry, io.BytesIO(data))
    return config_digest, manifest_digest


def artifacts(root):
    result = []
    for arch in builder.ARCHES:
        folder = root / arch
        images = {}
        for component in builder.COMPONENTS:
            file = f"images/{component}-linux-{arch}.tar.gz"
            path = folder / file
            config_digest, manifest_digest = archive(path, arch, builder.tags_for(component))
            sha, size = builder.hash_file(path)
            images[component] = {"file": file, "sha256": sha, "size": size, "id": manifest_digest,
                                 "tags": builder.tags_for(component), "expectedImageId": manifest_digest,
                                 "configDigest": config_digest, "platform": "linux/" + arch,
                                 "digests": [f"{builder.RELAY_IMAGE if component == 'relay' else 'caddy'}@sha256:" + "d" * 64]}
        metadata = {"schema": 1, "arch": arch, "relay_version": "0.1.1", "images": images}
        (folder / "partial-metadata.json").write_bytes(builder.canonical(metadata))
        result.append(folder)
    return result


def sources(root, script=None):
    root.mkdir()
    for name in builder.PAYLOAD_FILES:
        text = "fixture\n"
        if name == "install.sh":
            text = script or '#!/bin/bash\nprintf "fixture-help:%s\\n" "$*"\n'
        (root / name).write_text(text)
    return root


def make(root, script=None):
    inputs = artifacts(root / "artifacts")
    src = sources(root / "source", script)
    out = root / "release"
    builder.assemble(inputs, out, "https://mirror.example.com/relay-downloads/releases/test-1", "test-1", source_dir=src)
    return inputs, src, out


def fails(action):
    try:
        action()
    except (builder.Failure, ValueError):
        return
    raise AssertionError("invalid package accepted")


def assemble_checks(root):
    inputs, src, out = make(root)
    raw = (out / "mirror-manifest.json").read_bytes()
    manifest = json.loads(raw)
    assert raw == builder.canonical(manifest)
    assert set(manifest) == {"schema", "release", "relay_version", "images"}
    assert manifest["schema"] == 1 and manifest["relay_version"] == "0.1.1"
    assert manifest["release"] == "test-1"
    assert b"mirror.example.com" not in raw
    for arch, images in manifest["images"].items():
        for component, item in images.items():
            assert set(item) == {"file", "sha256", "size", "id", "tags"}
            assert builder.hash_file(out / item["file"]) == (item["sha256"], item["size"])
            assert item["tags"] == builder.tags_for(component)
    assert hashlib.sha256(raw).hexdigest() in (out / "install.sh").read_text()
    subprocess.run(["bash", "-n", str(out / "install.sh")], check=True)
    fails(lambda: builder.assemble(inputs, out, "https://mirror.example.com/releases/test-1", "test-1", source_dir=src))
    cli_output = root / "cli-release"
    result = subprocess.run([sys.executable, str(ROOT / "deploy/relay/build-mirror.py"), "assemble", "--artifacts", *map(str, inputs),
                             "--output", str(cli_output), "--base-url", "https://mirror.example.com/releases/test-1", "--release", "test-1"],
                            stdin=subprocess.DEVNULL, text=True, capture_output=True, timeout=5)
    assert result.returncode == 0, result.stdout + result.stderr
    assert (cli_output / "mirror-manifest.json").read_bytes() == raw
    assert {path.name for path in cli_output.iterdir()} == {"images", "install.sh", "mirror-manifest.json"}


def reject_checks(root):
    inputs = artifacts(root / "artifacts")
    src = sources(root / "source")
    metadata_path = inputs[0] / "partial-metadata.json"
    original = json.loads(metadata_path.read_bytes())
    counter = 0
    def check(mutator):
        nonlocal counter
        counter += 1
        data = copy.deepcopy(original)
        mutator(data)
        metadata_path.write_bytes(builder.canonical(data))
        fails(lambda: builder.assemble(inputs, root / f"out-{counter}", "https://mirror.example.com/releases/test-1", "test-1", source_dir=src))
        metadata_path.write_bytes(builder.canonical(original))
    check(lambda d: d["images"]["relay"].update(sha256="a" * 64))
    check(lambda d: d["images"]["relay"].update(size=1))
    check(lambda d: d["images"]["relay"].update(size=True))
    check(lambda d: d["images"]["relay"].update(file="../escape.tar.gz"))
    check(lambda d: d["images"]["relay"].update(tags=["evil:latest"]))
    check(lambda d: d["images"]["relay"].update(expectedImageId="sha256:" + "b" * 64))
    check(lambda d: d["images"]["relay"].update(platform="linux/arm64"))
    check(lambda d: d["images"]["relay"].update(digests=["private.example.com@sha256:" + "d" * 64]))
    check(lambda d: d.update(unknown=True))
    fails(lambda: builder.assemble([inputs[0], inputs[0]], root / "duplicate", "https://mirror.example.com/releases/test-1", "test-1", source_dir=src))
    for value in ["http://mirror.example.com/test-1", "https://a:b@mirror.example.com/test-1", "https://mirror.example.com/test-1?q=1", "https://mirror.example.com/test-1#x", "https://mirror.example.com/$(touch injected)/test-1", "https://mirror.example.com/../test-1", "https://mirror.example.com/%2e%2e/test-1"]:
        fails(lambda: builder.assemble(inputs, root / "invalid-url", value, "test-1", source_dir=src))
    for release in ["../bad", "$(touch injected)", "bad;exit", "-bad", "a/b", "a\nb"]:
        fails(lambda: builder.assemble(inputs, root / "invalid-release", "https://mirror.example.com/releases/" + release, release, source_dir=src))
    fails(lambda: builder.build_images("amd64", root / "version", "0.1.1;touch injected"))
    for mutation in ["tags", "arch", "two-images", "traversal", "symlink", "repositories", "oci-index", "manifest-digest"]:
        changed = artifacts(root / ("archive-" + mutation))
        meta_path = changed[0] / "partial-metadata.json"
        meta = json.loads(meta_path.read_bytes())
        entry = meta["images"]["relay"]
        tarpath = changed[0] / entry["file"]
        files, config_digest, manifest_digest = image_files("arm64" if mutation == "arch" else "amd64", builder.tags_for("relay"))
        layer_path = "blobs/sha256/" + hashlib.sha256(LAYER).hexdigest()
        if mutation == "tags":
            files["manifest.json"] = builder.canonical([{"Config": "blobs/sha256/" + config_digest[7:], "RepoTags": ["evil:latest"],
                                                         "Layers": [layer_path]}])
        if mutation == "two-images":
            item = json.loads(files["manifest.json"])
            files["manifest.json"] = builder.canonical([item[0], dict(item[0])])
        if mutation == "repositories":
            files["repositories"] = builder.canonical({"evil": {"latest": "a" * 64}})
        if mutation == "oci-index":
            files["index.json"] = builder.canonical({"schemaVersion": 2, "manifests": []})
        if mutation == "manifest-digest":
            index = json.loads(files["index.json"])
            index["manifests"][0]["digest"] = "sha256:" + "0" * 64
            files["index.json"] = builder.canonical(index)
        with tarfile.open(tarpath, "w:gz") as tar:
            for name, data in files.items():
                member = tarfile.TarInfo(name)
                member.size = len(data)
                tar.addfile(member, io.BytesIO(data))
            if mutation in ("traversal", "symlink"):
                member = tarfile.TarInfo("../escape" if mutation == "traversal" else "linked")
                if mutation == "symlink":
                    member.type = tarfile.SYMTYPE
                    member.linkname = layer_path
                tar.addfile(member)
        entry.update(id=manifest_digest, configDigest=config_digest, expectedImageId=manifest_digest)
        sha, size = builder.hash_file(tarpath)
        entry.update(sha256=sha, size=size)
        meta_path.write_bytes(builder.canonical(meta))
        fails(lambda: builder.assemble(changed, root / ("bad-archive-" + mutation), "https://mirror.example.com/releases/test-1", "test-1", source_dir=src))
    target = src / "auto-proxy.py"
    target.unlink()
    target.symlink_to(src / "image-bundle.py")
    fails(lambda: builder.assemble(inputs, root / "source-link", "https://mirror.example.com/releases/test-1", "test-1", source_dir=src))
    target.unlink()
    target.write_text("fixture")
    archive_path = inputs[0] / original["images"]["relay"]["file"]
    archive_path.unlink()
    archive_path.symlink_to(inputs[1] / "images/relay-linux-arm64.tar.gz")
    fails(lambda: builder.assemble(inputs, root / "archive-link", "https://mirror.example.com/releases/test-1", "test-1", source_dir=src))


def wrapper_checks(root):
    script = '''#!/bin/bash
set -eu
[ "$(python3 -c 'import os,stat,sys;print(oct(stat.S_IMODE(os.stat(sys.argv[1]).st_mode))[2:])' "$(dirname "$0")")" = 700 ]
for name in auto-proxy.py image-bundle.py Caddyfile docker-compose.yml; do [ -f "$(dirname "$0")/$name" ]; done
printf '%s\\n' "BASE=$RELAY_IMAGE_MIRROR_BASE" "SHA=$RELAY_IMAGE_MIRROR_SHA256" "ARGS=$*"
if IFS= read -r unexpected; then echo CONSUMED_STDIN; exit 99; fi
printf '%s' "$(dirname "$0")" > "$TEST_TMP_RECORD"
if [ "${1:-}" = signal ]; then
  trap 'test -f "$(dirname "$0")/image-bundle.py"; echo ROLLBACK_FINISHED; exit 143' TERM
  trap 'test -f "$(dirname "$0")/image-bundle.py"; echo ROLLBACK_FINISHED; exit 130' INT
  echo READY
  while :; do sleep 0.1; done
fi
exit "${TEST_STATUS:-0}"
'''
    _, _, out = make(root, script)
    # Also execute the current complete installer, with mutation/network commands
    # replaced by tripwires. --help and --proxy-guide must remain read-only.
    actual = root / "actual-install.sh"
    actual.write_text(builder.make_wrapper(ROOT / "deploy/relay", "https://mirror.example.com/releases/test-1", "a" * 64))
    commands = root / "commands"
    commands.mkdir()
    tripwire = root / "tripwire"
    for name in ("docker", "curl", "install", "systemctl", "apt-get"):
        command = commands / name
        command.write_text('#!/bin/sh\nprintf called > "$TEST_TRIPWIRE"\nexit 99\n')
        command.chmod(0o700)
    for arg in ("--help", "--proxy-guide"):
        result = subprocess.run(["bash", str(actual), arg], stdin=subprocess.DEVNULL, text=True, capture_output=True,
                                env={**os.environ, "PATH": str(commands) + os.pathsep + os.environ["PATH"], "TEST_TRIPWIRE": str(tripwire)}, timeout=5)
        assert result.returncode == 0, result.stdout + result.stderr
        assert result.stdout and not tripwire.exists()
    record = root / "tmp-record"
    env = {**os.environ, "TEST_TMP_RECORD": str(record), "TEST_STATUS": "37"}
    result = subprocess.run(["bash", str(out / "install.sh"), "--help"], input="DO_NOT_CONSUME\n", text=True, capture_output=True, env=env, timeout=5)
    assert result.returncode == 37, result.stdout + result.stderr
    assert "CONSUMED_STDIN" not in result.stdout
    assert "BASE=https://mirror.example.com/relay-downloads/releases/test-1" in result.stdout
    assert "ARGS=--help" in result.stdout
    assert not Path(record.read_text()).exists()
    # Piping the installer cannot lend its remaining source bytes to the child.
    env["TEST_STATUS"] = "0"
    result = subprocess.run(["bash", "-s", "--", "--help"], input=(out / "install.sh").read_text(), text=True, capture_output=True, env=env, timeout=5)
    assert result.returncode == 0, result.stdout + result.stderr
    assert "CONSUMED_STDIN" not in result.stdout
    assert not Path(record.read_text()).exists()
    for signum, status in [(signal.SIGTERM, 143), (signal.SIGINT, 130)]:
        process = subprocess.Popen(["bash", str(out / "install.sh"), "signal"], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env)
        try:
            while process.stdout.readline().strip() != "READY":
                assert process.poll() is None
            process.send_signal(signum)
            stdout, stderr = process.communicate(timeout=5)
            assert process.returncode == status, stdout + stderr
            assert "ROLLBACK_FINISHED" in stdout
            assert not Path(record.read_text()).exists()
        finally:
            if process.poll() is None:
                process.terminate()
                process.communicate(timeout=5)
    # Force a write-stage failure after mkdtemp to cover exception cleanup.
    broken = root / "broken-install.sh"
    broken.write_text((out / "install.sh").read_text().replace('identity = os.lstat(root)',
                     'identity = os.lstat(root)\n    print("TEMP=" + root)\n    raise OSError("fixture write failure")'))
    result = subprocess.run(["bash", str(broken)], stdin=subprocess.DEVNULL, text=True, capture_output=True, timeout=5)
    assert result.returncode == 1
    temporary = next(line[5:] for line in result.stdout.splitlines() if line.startswith("TEMP="))
    assert not Path(temporary).exists()


def pty_checks(root):
    import pty
    import select
    script = '''#!/bin/bash
set -eu
[ "$#" -eq 0 ]
if IFS= read -r unexpected; then exit 99; fi
exec 3</dev/tty
printf 'TTY_PROMPT\\n'
IFS= read -r -u 3 answer
printf 'TTY_ANSWER:%s\\n' "$answer"
printf '%s' "$(dirname "$0")" > "$TEST_TMP_RECORD"
'''
    _, _, out = make(root, script)
    record = root / "tty-record"
    pid, master = pty.fork()
    if pid == 0:
        os.execve("/bin/bash", ["bash", str(out / "install.sh")], {**os.environ, "TEST_TMP_RECORD": str(record)})
    output = b""
    sent = False
    waited = False
    deadline = time.monotonic() + 6
    try:
        while time.monotonic() < deadline:
            ready, _, _ = select.select([master], [], [], 0.1)
            if ready:
                try:
                    block = os.read(master, 65536)
                except OSError:
                    block = b""
                output += block
                if b"TTY_PROMPT" in output and not sent:
                    os.write(master, b"operator-choice\n")
                    sent = True
                if not block:
                    break
            completed, status = os.waitpid(pid, os.WNOHANG)
            if completed:
                waited = True
                assert os.waitstatus_to_exitcode(status) == 0, output
                break
        else:
            raise AssertionError("wrapper lost its controlling terminal")
        if not waited:
            _, status = os.waitpid(pid, 0)
            waited = True
            assert os.waitstatus_to_exitcode(status) == 0, output
        assert b"TTY_ANSWER:operator-choice" in output, output
        assert not Path(record.read_text()).exists()
    finally:
        os.close(master)
        if not waited:
            os.kill(pid, signal.SIGTERM)
            os.waitpid(pid, 0)


class FakeRunner:
    def __init__(self):
        self.calls = []
        self.arch = "arm64"
        self.ids = {}
    def run(self, argv, timeout=30, label=None):
        self.calls.append(argv)
        if argv[:3] == ["docker", "image", "inspect"]:
            tag = argv[-1]
            component = "caddy" if tag == "caddy:2" else "relay"
            identity = self.ids.setdefault(component, image_files(self.arch, builder.tags_for(component))[2])
            return json.dumps([{"Id": identity, "Architecture": self.arch, "Os": "linux", "RepoTags": builder.tags_for(component), "RepoDigests": [f"{builder.RELAY_IMAGE if component == 'relay' else 'caddy'}@sha256:" + "d" * 64]}])
        return ""
    def save(self, tags, output, platform, timeout=600):
        assert platform == "linux/" + self.arch
        self.calls.append(["docker", "save", "--platform", platform, *tags])
        archive(output, self.arch, tags)


def images_checks(root):
    runner = FakeRunner()
    output = root / "images"
    builder.build_images("arm64", output, "0.1.1", runner=runner)
    metadata = json.loads((output / "partial-metadata.json").read_bytes())
    assert metadata["arch"] == "arm64"
    saves = [c for c in runner.calls if c[:2] == ["docker", "save"]]
    assert saves == [["docker", "save", "--platform", "linux/arm64", *builder.tags_for("relay")],
                     ["docker", "save", "--platform", "linux/arm64", "caddy:2"]]
    pulls = [c for c in runner.calls if c[:2] == ["docker", "pull"]]
    assert len(pulls) == 2 and all("linux/arm64" in c for c in pulls)
    loads = [c for c in runner.calls if c[:2] == ["docker", "load"]]
    assert len(loads) == 2
    assert not any("run" in c for c in runner.calls)
    fails(lambda: builder.build_images("arm64", output, "0.1.1", runner=runner))
    bad = FakeRunner()
    bad.arch = "amd64"
    fails(lambda: builder.build_images("arm64", root / "wrong-arch", "0.1.1", runner=bad))
    class BadLoad(FakeRunner):
        def run(self, argv, timeout=30, label=None):
            result = super().run(argv, timeout, label)
            if argv[:2] == ["docker", "load"]:
                self.ids["relay"] = "sha256:" + "b" * 64
            return result
    fails(lambda: builder.build_images("arm64", root / "wrong-loaded-id", "0.1.1", runner=BadLoad()))


def runner_checks(root):
    runner = builder.Runner()
    assert runner.run([sys.executable, "-c", "print('safe')"]).strip() == "safe"
    fails(lambda: runner.run([sys.executable, "-c", "import time; time.sleep(30)"], timeout=0.1))
    fails(lambda: runner.run([sys.executable, "-c", "import sys; print('PRIVATE_ENV', file=sys.stderr);sys.exit(4)"]))
    # The actual save pipeline writes directly to a compressed file. Fake only the
    # docker executable; use the real gzip and process lifecycle implementation.
    docker = root / "docker"
    docker.write_text('#!/bin/sh\n[ "$1" = save ] && [ "$2" = --platform ] && [ "$3" = linux/amd64 ] && [ "$4" = caddy:2 ] || exit 91\nprintf large-stream-fixture\n')
    docker.chmod(0o700)
    old = os.environ["PATH"]
    os.environ["PATH"] = str(root) + os.pathsep + old
    try:
        output = root / "stream.gz"
        runner.save(["caddy:2"], output, "linux/amd64", timeout=2)
        import gzip
        assert gzip.decompress(output.read_bytes()) == b"large-stream-fixture"
        docker.write_text("#!/bin/sh\nsleep 30\n")
        fails(lambda: runner.save(["caddy:2"], root / "timeout.gz", "linux/amd64", timeout=0.1))
    finally:
        os.environ["PATH"] = old



def diagnostics_checks(root):
    docker = root / "docker"
    docker.write_text("#!/bin/sh\\nprintf 'PRIVATE_ENV_MARKER\\n' >&2\\nexit 7\\n")
    docker.chmod(0o700)
    old = os.environ["PATH"]
    os.environ["PATH"] = str(root) + os.pathsep + old
    try:
        try:
            builder.Runner().run(["docker", "pull"], label="pull relay")
        except builder.Failure as error:
            message = str(error)
        else:
            raise AssertionError("failure expected")
    finally:
        os.environ["PATH"] = old
    assert " at pull relay" in message and "PRIVATE_ENV_MARKER" not in message, message

    class LabelRunner(FakeRunner):
        def __init__(self, match):
            super().__init__()
            self.match = match

        def run(self, argv, timeout=30, label=None):
            if argv[:len(self.match)] == self.match:
                raise builder.Failure("stage=" + str(label))
            return super().run(argv, timeout, label)

    for match, expected in ((["docker", "pull"], "pull relay"), (["docker", "tag"], "tag relay"),
                            (["docker", "image"], "inspect relay"), (["docker", "load"], "load relay")):
        try:
            builder.build_images("arm64", root / ("diag-" + match[1]), "0.1.1", runner=LabelRunner(match))
        except builder.Failure as error:
            assert str(error) == "stage=" + expected, str(error)
        else:
            raise AssertionError("failure expected")

with tempfile.TemporaryDirectory(prefix="relay-mirror-fixture-") as directory:
    globals()[sys.argv[1] + "_checks"](Path(directory))
print("checks passed")
