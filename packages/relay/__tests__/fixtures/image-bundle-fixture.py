"""In-memory genuine Docker-save tar fixtures; no real Docker or network calls."""
import copy
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import signal
import sys
import tarfile


def load_module(path):
    spec = importlib.util.spec_from_file_location("test_image_bundle", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def encoded(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":")).encode()


class ImageFixture:
    def __init__(self, module, options=None):
        self.module = module
        self.options = options or {}
        self.calls = []
        self.download_roots = set()
        self.loaded = []
        self.config_digests = {}
        self.cache = {}
        self.archives = {}
        self.manifest = {"schema": 1, "release": "fixture-v1", "relay_version": "0.1.1", "images": {}}
        for arch in ("amd64", "arm64"):
            self.manifest["images"][arch] = {}
            for component in ("relay", "caddy"):
                tags = module.TAGS[component]
                mode = self.options.get("archive")
                config = encoded({"architecture": self.options.get("config_arch", arch), "os": "linux",
                                  "config": {"Cmd": [component]}, "rootfs": {"type": "layers", "diff_ids": ["sha256:" + "f" * 64]}})
                config_digest = "sha256:" + hashlib.sha256(config).hexdigest()
                self.config_digests[(arch, component)] = config_digest
                config_path = "blobs/sha256/" + config_digest[7:]
                layer = b"fixture-layer"
                layer_digest = "sha256:" + hashlib.sha256(layer).hexdigest()
                layer_path = "blobs/sha256/" + layer_digest[7:]
                image = {"schemaVersion": 2, "mediaType": "application/vnd.oci.image.manifest.v1+json",
                         "config": {"mediaType": "application/vnd.oci.image.config.v1+json",
                                    "digest": config_digest, "size": len(config)},
                         "layers": [{"mediaType": "application/vnd.oci.image.layer.v1.tar+gzip",
                                     "digest": layer_digest, "size": len(layer)}]}
                if mode == "oci-other-config":
                    image["config"]["digest"] = "sha256:" + "0" * 64
                if mode == "oci-bad-layer":
                    image["layers"][0]["digest"] = "sha256:" + "0" * 64
                if mode == "oci-external":
                    image["layers"][0]["urls"] = ["https://untrusted.example.com/layer"]
                image_bytes = encoded(image)
                manifest_digest = "sha256:" + hashlib.sha256(image_bytes).hexdigest()
                manifest = [{"Config": config_path, "RepoTags": list(tags), "Layers": [layer_path]}]
                files = {config_path: config, layer_path: layer, "manifest.json": encoded(manifest),
                         "blobs/sha256/" + manifest_digest[7:]: image_bytes,
                         "oci-layout": encoded({"imageLayoutVersion": "1.0.0"})}
                descriptors = []
                for tag in tags:
                    full_name = "docker.io/library/" + tag if component == "caddy" else tag
                    named = {"mediaType": image["mediaType"], "digest": manifest_digest, "size": len(image_bytes),
                             "platform": {"architecture": arch, "os": "linux"},
                             "annotations": {"io.containerd.image.name": full_name,
                                             "org.opencontainers.image.ref.name": tag.rsplit(":", 1)[1]}}
                    if mode == "oci-ref":
                        named["annotations"]["io.containerd.image.name"] = "untrusted/image:latest"
                    if mode == "oci-ref-only":
                        del named["annotations"]["io.containerd.image.name"]
                    descriptors.append(named)
                attestation = self.options.get("attestation")
                if attestation:
                    evidence = encoded({"schemaVersion": 2, "mediaType": "application/vnd.oci.image.manifest.v1+json",
                                        "config": {"mediaType": "application/vnd.oci.image.config.v1+json",
                                                   "digest": "sha256:" + "a" * 64, "size": 2}, "layers": []})
                    evidence_digest = "sha256:" + hashlib.sha256(evidence).hexdigest()
                    files["blobs/sha256/" + evidence_digest[7:]] = evidence
                    subject = "sha256:" + "b" * 64 if attestation == "bad-subject" else manifest_digest
                    descriptors.append({"mediaType": "application/vnd.oci.image.manifest.v1+json",
                                        "digest": evidence_digest, "size": len(evidence),
                                        "annotations": {"io.containerd.manifest.subject": subject}})
                if mode == "oci-tags":
                    extra = copy.deepcopy(descriptors[0])
                    extra["annotations"]["io.containerd.image.name"] = tags[0]
                    descriptors.append(extra)
                index = {"schemaVersion": 2, "mediaType": "application/vnd.oci.image.index.v1+json",
                         "manifests": descriptors}
                if mode == "oci-nested":
                    nested = encoded({"schemaVersion": 2, "manifests": descriptors})
                    nested_digest = "sha256:" + hashlib.sha256(nested).hexdigest()
                    files["blobs/sha256/" + nested_digest[7:]] = nested
                    index["manifests"] = [{"mediaType": "application/vnd.oci.image.index.v1+json",
                                           "digest": nested_digest, "size": len(nested)}]
                if mode == "oci-other":
                    index["manifests"] = [{"mediaType": "application/vnd.oci.image.index.v1+json"}]
                files["index.json"] = encoded(index)
                if mode == "path":
                    files["../escape"] = b"must never extract"
                if mode == "absolute":
                    files["/escape"] = b"must never extract"
                if mode == "drive":
                    files["C:/escape"] = b"must never extract"
                if mode == "backslash":
                    files["layer\\escape"] = b"must never extract"
                if mode == "tag":
                    manifest[0]["RepoTags"] += ["untrusted/image:latest"]
                if mode == "config":
                    files[config_path] = config + b" "
                if mode == "multi":
                    manifest.append(copy.deepcopy(manifest[0]))
                if mode == "missing-layer":
                    del files[layer_path]
                if mode == "repositories":
                    files["repositories"] = encoded({"untrusted/image": {"latest": "f" * 64}})
                files["manifest.json"] = encoded(manifest)
                unsafe = {"symlink": tarfile.SYMTYPE, "hardlink": tarfile.LNKTYPE, "device": tarfile.CHRTYPE}.get(mode)
                memory = io.BytesIO()
                with tarfile.open(fileobj=memory, mode="w:gz") as archive:
                    for name, content in files.items():
                        info = tarfile.TarInfo(name)
                        info.size = len(content)
                        archive.addfile(info, io.BytesIO(content))
                    if unsafe is not None:
                        info = tarfile.TarInfo("unsafe")
                        info.type = unsafe
                        info.linkname = config_path
                        archive.addfile(info)
                    if mode == "duplicate":
                        info = tarfile.TarInfo("manifest.json")
                        info.size = 2
                        archive.addfile(info, io.BytesIO(b"[]"))
                archive_bytes = memory.getvalue()
                entry = {"file": f"images/{component}-linux-{arch}.tar.gz", "sha256": hashlib.sha256(archive_bytes).hexdigest(),
                         "size": len(archive_bytes), "id": manifest_digest, "tags": list(tags)}
                self.archives[entry["file"]] = archive_bytes
                self.manifest["images"][arch][component] = entry
        field = self.options.get("manifest_field")
        selected = self.manifest["images"]["amd64"]["relay"]
        if field == "schema": self.manifest["schema"] = True
        if field == "release": self.manifest["release"] = "../unsafe"
        if field == "version": self.manifest["relay_version"] = "9.0.0"
        if field == "arch": del self.manifest["images"]["arm64"]
        if field == "file": selected["file"] = "../relay.tar.gz"
        if field == "sha": selected["sha256"] = "A" * 64
        if field == "size": selected["size"] = 2 ** 31 + 1
        if field == "zero-size": selected["size"] = 0
        if field == "bool-size": selected["size"] = True
        if field == "id": selected["id"] = "sha256:" + "A" * 64
        if field == "tags": selected["tags"] = ["untrusted/image:latest"]
        if field == "extra": self.manifest["unexpected"] = True
        self.data = encoded(self.manifest)
        if field == "duplicate": self.data = self.data.replace(b'"schema":1', b'"schema":1,"schema":1')
        if field == "noncanonical": self.data = json.dumps(self.manifest, indent=2).encode()
        if field == "large": self.data += b" " * (64 * 1024)
        self.sha = hashlib.sha256(self.data).hexdigest()
        classic = self.options.get("store") == "classic"
        if self.options.get("cache"):
            for component in ("relay", "caddy"):
                entry = self.manifest["images"]["amd64"][component]
                for tag in entry["tags"]:
                    cached = {"Id": self.config_digests[("amd64", component)] if classic else entry["id"], "Os": "linux", "Architecture": "amd64"}
                    if not classic:
                        cached["Descriptor"] = {"digest": entry["id"], "mediaType": "application/vnd.oci.image.manifest.v1+json"}
                    self.cache[tag] = cached
            if self.options["cache"] == "partial": self.cache.pop(module.TAGS["relay"][1], None)
            if self.options["cache"] == "wrong-arch": self.cache[module.TAGS["relay"][0]]["Architecture"] = "arm64"
    def run(self, argv, timeout=30, input_text=None):
        self.calls.append(argv)
        if argv[:3] == ["docker", "context", "inspect"]:
            return json.dumps([{"Endpoints": {"docker": {"Host": self.options.get("context", "unix:///var/run/docker.sock")}}}])
        command = argv[3:] if argv[:2] == ["docker", "--host"] else argv[1:]
        if command[:1] == ["info"]:
            return json.dumps({"OSType": self.options.get("os", "linux"), "Architecture": self.options.get("arch", "x86_64")})
        if command[:2] == ["image", "inspect"]:
            if command[2] not in self.cache:
                raise RuntimeError("private-value-must-not-leak")
            return json.dumps([self.cache[command[2]]])
        if command[:2] == ["image", "load"]:
            self.loaded.append(command[-1])
            if self.options.get("fail_load"):
                raise RuntimeError("private-value-must-not-leak")
            if self.options.get("signal_load"):
                signal.raise_signal(signal.SIGTERM)
            arch = self.module.ARCHES.get(self.options.get("arch", "x86_64"), "amd64")
            component = Path(command[-1]).name.split(".")[0]
            entry = self.manifest["images"][arch][component]
            for tag in entry["tags"]:
                classic = self.options.get("store") == "classic"
                observed = self.config_digests[(arch, component)] if classic else entry["id"]
                self.cache[tag] = {"Id": "sha256:" + "0" * 64 if self.options.get("post_id") else observed,
                                   "Os": "linux", "Architecture": "amd64" if self.options.get("post_arch") else arch}
            if self.options.get("post_missing"): self.cache.pop(entry["tags"][-1])
            return "Loaded image"
        if argv[0] == "curl":
            destination = Path(argv[argv.index("--output") + 1])
            self.download_roots.add(str(destination.parent))
            url = argv[argv.index("--url") + 1]
            if url.endswith("/mirror-manifest.json"):
                destination.write_bytes(self.data)
            else:
                content = self.archives["images/" + url.split("/images/", 1)[1]]
                if self.options.get("signal_download"):
                    destination.write_bytes(content[:10])
                    signal.raise_signal(getattr(signal, self.options["signal_download"]))
                if self.options.get("download_partial"):
                    destination.write_bytes(content[:10])
                    raise RuntimeError("private-value-must-not-leak")
                if self.options.get("archive_hash"): content = content[:-1] + bytes([content[-1] ^ 1])
                if self.options.get("archive_size"): content = content[:-1]
                destination.write_bytes(content)
            return ""
        raise RuntimeError("unexpected fake command")


if __name__ == "__main__":
    sys.dont_write_bytecode = True
    module = load_module(sys.argv[1])
    options = json.loads(sys.argv[2])
    runner = ImageFixture(module, options)
    os.environ.update(options.get("docker_env", {}))
    messages = []
    error = None
    result = None
    try:
        result = module.acquire_images(runner, options.get("base", "https://mirror.example.com/releases/v1"),
                                       options.get("sha", "0" * 64 if options.get("manifest_hash") else runner.sha),
                                       components=options.get("components", ["relay"]), output=messages.append)
    except module.ImageBundleError as failure:
        error = str(failure)
    except Exception as failure:
        error = "unexpected:" + type(failure).__name__
    print(json.dumps({"result": result, "error": error, "calls": runner.calls, "loaded": runner.loaded,
                      "output": messages, "remaining": [p for p in runner.download_roots if Path(p).exists()]}))
