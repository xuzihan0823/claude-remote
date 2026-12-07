#!/usr/bin/env python3
"""Explicit CI-only real Docker fixture; never run against production names."""
from __future__ import annotations

import base64
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import re
import shutil
import signal
import socket
import ssl
import subprocess
import sys
import tempfile
import time
import uuid

LABEL = "io.claude-remote.relay-integration"
DOMAIN = "relay.example.test"
IMAGE = "ghcr.io/xuzihan0823/claude-remote-relay:0.1.1"


def run(argv, timeout=30):
    result = subprocess.run(argv, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=timeout)
    if result.returncode:
        # This fixture only handles ephemeral CI resources; never include stdout,
        # inspect payloads, generated keys, or helper success commands in errors.
        diagnostic = re.sub(r"[a-f0-9]{64}", "<redacted>", result.stderr.strip())[:2000]
        raise RuntimeError("fixture command failed: " + " ".join(argv[:3]) + ": " + diagnostic)
    return result.stdout


def inspect(kind, identifier):
    result = subprocess.run(["docker", kind, "inspect", identifier], stdin=subprocess.DEVNULL,
                            capture_output=True, text=True, timeout=15)
    if result.returncode:
        return None
    values = json.loads(result.stdout)
    assert len(values) == 1, "resource identity must be unique"
    return values[0]


def private_file(path, text):
    path.write_text(text, encoding="utf-8")
    path.chmod(0o600)


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


class Confirm(io.StringIO):
    def readline(self, size=-1):
        return "y\n"


def scenario(helper, mode, identity):
    spec = importlib.util.spec_from_file_location("relay_auto_proxy_docker", helper)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    # Test injection pins a public image; production CLI has no test overrides.
    module.IMAGE = IMAGE
    token = uuid.uuid4().hex
    prefix = "cr-relay-ci-" + token[:16]
    caddy_name, backend_name, network_name = (prefix + suffix for suffix in ("-caddy", "-backend", "-net"))
    root = Path(tempfile.mkdtemp(prefix="relay-auto-proxy-docker-")).resolve()
    root.chmod(0o700)
    legacy, certs = root / "legacy", root / "certs"
    legacy.mkdir(mode=0o700)
    certs.mkdir(mode=0o700)
    sites = legacy / "sites"
    sites.mkdir(mode=0o700)
    caddyfile, business = legacy / "Caddyfile", sites / "business.caddy"
    private_file(caddyfile, "(tls-acme) {\n}\n"
                 "(tls-ip) {\n  tls {\n    issuer acme {\n      profile shortlived\n"
                 "      disable_tlsalpn_challenge\n    }\n  }\n}\n"
                 "(tls-files) {\n  tls /certs/fullchain.pem /certs/privkey.pem\n}\n"
                 "{$RELAY_DOMAIN} {\n"
                 "  import tls-{$RELAY_TLS_MODE:acme}\n"
                 "  import /etc/caddy/sites/*.caddy\n"
                 "  respond 404\n}\n")
    private_file(business, 'handle / {\n  redir * /app/ 302\n}\n'
                 'handle /app/* {\n  respond "original-app" 200\n}\n')
    original_files = {path: path.read_bytes() for path in (caddyfile, business)}
    network_id = caddy_id = None
    backend_id = None
    backend_transaction = None
    cleanup_errors = []
    try:
        run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
             "-subj", "/CN=Relay Integration Test CA", "-addext", "basicConstraints=critical,CA:TRUE,pathlen:0",
             "-addext", "keyUsage=critical,keyCertSign,cRLSign", "-addext", "subjectKeyIdentifier=hash",
             "-keyout", str(certs / "ca.key"), "-out", str(certs / "ca.pem")])
        run(["openssl", "req", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=" + DOMAIN,
             "-keyout", str(certs / "privkey.pem"), "-out", str(certs / "server.csr")])
        private_file(certs / "server.ext", "subjectAltName=DNS:" + DOMAIN + "\nextendedKeyUsage=serverAuth\n"
                     "basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\n"
                     "subjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid,issuer\n")
        run(["openssl", "x509", "-req", "-days", "1", "-in", str(certs / "server.csr"),
             "-CA", str(certs / "ca.pem"), "-CAkey", str(certs / "ca.key"), "-CAcreateserial",
             "-extfile", str(certs / "server.ext"), "-out", str(certs / "fullchain.pem")])
        for path in certs.iterdir():
            path.chmod(0o600)
        network_id = run(["docker", "network", "create", "--label", LABEL + "=" + token, network_name]).strip()
        assert re.fullmatch(r"[a-f0-9]{64}", network_id), "network ID must be immutable"
        caddy_id = run(["docker", "create", "--name", caddy_name, "--label", LABEL + "=" + token,
                        "--label", "com.docker.compose.service=caddy", "--label",
                        "com.docker.compose.project.working_dir=" + str(legacy), "--network", network_id,
                        "-e", "RELAY_DOMAIN=" + DOMAIN, "-e", "RELAY_TLS_MODE=files", "-p", "0.0.0.0::443",
                        "--mount", f"type=bind,src={caddyfile},dst=/etc/caddy/Caddyfile,readonly",
                        "--mount", f"type=bind,src={sites},dst=/etc/caddy/sites,readonly",
                        "--mount", f"type=bind,src={certs},dst=/certs,readonly", "caddy:2"]).strip()
        assert re.fullmatch(r"[a-f0-9]{64}", caddy_id), "Caddy ID must be immutable"
        run(["docker", "start", caddy_id])
        caddy = inspect("container", caddy_id)
        bindings = caddy["NetworkSettings"]["Ports"]["443/tcp"]
        assert len(bindings) == 1 and bindings[0]["HostIp"] == "0.0.0.0", "CI Caddy must use one ephemeral IPv4 port"
        https_port = int(bindings[0]["HostPort"])
        assert https_port > 1024, "CI Caddy must not bind a privileged production port"
        local_port = free_port()
        ca = str(certs / "ca.pem")

        class TrustRunner(module.Runner):
            def __init__(self):
                self.failed_validations = 0
                self.caddy_baseline = None

            def run(self, argv, timeout=30, input_text=None):
                if argv[0] == "curl":
                    argv = [argv[0], "--cacert", ca, *argv[1:]]
                try:
                    stdout = super().run(argv, timeout=timeout, input_text=input_text)
                    if argv == ["docker", "container", "inspect", caddy_id]:
                        values = json.loads(stdout)
                        if len(values) == 1 and values[0].get("Id") == caddy_id:
                            current = values[0]
                            if self.caddy_baseline is None:
                                self.caddy_baseline = current
                            elif module.metadata_digest(self.caddy_baseline) != module.metadata_digest(current):
                                fields = sorted(key for key in self.caddy_baseline.keys() | current.keys()
                                                if re.fullmatch(r"[A-Za-z0-9_]+", key)
                                                and self.caddy_baseline.get(key) != current.get(key))
                                print("CI_CADDY_CHANGED_FIELDS=" + "/".join(fields), file=sys.stderr, flush=True)
                    return stdout
                except module.Failure as error:
                    if argv[:2] == ["docker", "exec"] and "validate" in argv:
                        self.failed_validations += 1
                    # CI-only stderr diagnostics: never dump stdout, full argv, metadata, or env.
                    command = argv[:2] if argv[0] == "docker" else argv[:1]
                    if command in (["docker", "container"], ["docker", "network"], ["docker", "context"]):
                        command += argv[2:3]
                    elif command == ["docker", "exec"] and argv[3:4] == ["caddy"]:
                        command += argv[3:5]
                    diagnostic = str(getattr(error, "diagnostic", "") or "<stderr unavailable>")
                    if "inspect" in command or "config" in command or "env" in command:
                        diagnostic = "<metadata/environment command stderr omitted>"
                    else:
                        diagnostic = diagnostic.replace(str(root), "<fixture-root>")
                        diagnostic = re.sub(r"-----BEGIN [^-]+-----.*?-----END [^-]+-----", "<redacted-pem>", diagnostic, flags=re.S)
                        diagnostic = re.sub(r"(?i)(authorization\s*:\s*bearer\s+)\S+", r"\1<redacted>", diagnostic)
                        diagnostic = re.sub(r"(?i)((?:RELAY_[A-Z_]+|secret|token|password|api[_-]?key)\s*[:=]\s*)[^\s,;]+", r"\1<redacted>", diagnostic)
                        diagnostic = re.sub(r"(https?://)[^/\s@]+@", r"\1<redacted>@", diagnostic)
                        diagnostic = re.sub(r"\b[a-fA-F0-9]{32,}\b", "<redacted-hex>", diagnostic)
                        diagnostic = re.sub(r"[A-Za-z0-9_-]{43,}", "<redacted-token>", diagnostic)
                        diagnostic = re.sub(r"[\x00-\x1f\x7f]+", " ", diagnostic)
                    print("CI_RUNNER_FAILURE " + " ".join(command) + ": " + diagnostic[:1200], file=sys.stderr, flush=True)
                    raise

        def request(path, head=False):
            args = ["curl", "--silent", "--show-error", "--fail", "--noproxy", "*", "--max-time", "5", "--cacert", ca]
            if head:
                args += ["--head", "--output", "/dev/null", "--write-out", "%{http_code}"]
            args += ["--connect-to", f"{DOMAIN}:{https_port}:127.0.0.1:{https_port}", f"https://{DOMAIN}:{https_port}" + path]
            return run(args, timeout=8)

        deadline = time.monotonic() + 30
        original_root = None
        while True:
            try:
                original_root = request("/")
                assert request("/", head=True) == "302", "initial business root must redirect"
                break
            except RuntimeError:
                if time.monotonic() >= deadline:
                    raise
                time.sleep(0.25)
        assert request("/app/") == "original-app", "initial app route must respond"
        runner = TrustRunner()

        def make_proxy():
            proxy = module.AutoProxy(legacy, runner=runner, backend_dir=root / "backend",
                                     backup_root=root / "backups", backend_name=backend_name,
                                     local_port=local_port, safety_root=root, tty_factory=Confirm,
                                     output=io.StringIO(), health_timeout=30)
            return proxy

        proxy = make_proxy()
        if mode == "validate-rollback":
            # Only inject content; real helper writes/tracks it and real Caddy rejects it.
            proxy.fragment_content = "this_is_an_invalid_caddy_directive {\n"
        status = proxy.execute()
        backend_id = proxy.created_backend_id
        backend_transaction = proxy.transaction
        expected = 1 if mode == "validate-rollback" else 0
        assert status == expected, "helper returned unexpected status: " + str(status) + "; " + re.sub(
            r"[a-f0-9]{64}", "<redacted>", proxy.output.getvalue())
        if mode == "success":
            backend = inspect("container", backend_name)
            assert backend and backend["Id"] == backend_id, "real helper must create the backend"
            assert backend["Config"]["Image"] == IMAGE, "integration must use the pinned public image"
            assert json.loads(request("/healthz"))["ok"] is True, "HTTPS must reach real Relay"
            key = (root / "backend" / "relay.env").read_bytes()
            assert request("/") == original_root and request("/", head=True) == "302" and request("/app/") == "original-app", "old business must remain"
            repeated = make_proxy()
            assert repeated.execute() == 0, "repeat must reuse the real backend: " + re.sub(
                r"[a-f0-9]{64}", "<redacted>", repeated.output.getvalue())
            assert inspect("container", backend_name)["Id"] == backend_id, "repeat must not replace backend"
            assert (root / "backend" / "relay.env").read_bytes() == key, "repeat must retain the key"
            assert json.loads(request("/healthz"))["ok"] is True, "repeat must retain HTTPS routing"
            # Exercise Caddy's real /agent upgrade with a fixture-only identity, no daemon.
            secret = next(line.partition("=")[2] for line in key.decode().splitlines() if line.startswith("RELAY_SECRET="))
            device_key, device_id = identity["deviceKey"], identity["deviceId"]
            ws_key = base64.b64encode(os.urandom(16)).decode()
            context = ssl.create_default_context(cafile=ca)
            with socket.create_connection(("127.0.0.1", https_port), timeout=5) as raw:
                with context.wrap_socket(raw, server_hostname=DOMAIN) as connection:
                    connection.sendall((f"GET /agent HTTP/1.1\r\nHost: {DOMAIN}:{https_port}\r\n"
                                        "Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\n"
                                        f"Sec-WebSocket-Key: {ws_key}\r\nAuthorization: Bearer {secret}\r\n"
                                        f"X-Device-Id: {device_id}\r\nX-Device-Key: {device_key}\r\n\r\n").encode())
                    response = b""
                    while b"\r\n\r\n" not in response and len(response) < 16384:
                        chunk = connection.recv(4096)
                        assert chunk, "WebSocket handshake must not close early"
                        response += chunk
                    header = response.split(b"\r\n\r\n", 1)[0].decode()
                    assert header.startswith("HTTP/1.1 101 "), "real /agent WebSocket upgrade must succeed"
                    accept = base64.b64encode(hashlib.sha1((ws_key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()).decode()
                    assert ("sec-websocket-accept: " + accept).lower() in header.lower(), "upgrade must return RFC6455 accept"
                    mask, close_code = os.urandom(4), b"\x03\xe8"
                    connection.sendall(b"\x88\x82" + mask + bytes(value ^ mask[index % 4] for index, value in enumerate(close_code)))
            endpoints = inspect("network", network_id)["Containers"]
            assert set(endpoints) == {caddy_id, backend_id}, "only fixture Caddy/backend may join the network"
        else:
            assert runner.failed_validations == 1, "real caddy validate must reject the injected fragment"
            assert inspect("container", backend_name) is None, "failed transaction must remove its new backend"
            assert not (root / "backend").exists(), "failed transaction must remove new key/directory"
            assert not (sites / module.FRAGMENT_NAME).exists(), "failed transaction must remove its fragment"
            assert set(inspect("network", network_id)["Containers"]) == {caddy_id}, "rollback must remove new network attachment"
        for path, content in original_files.items():
            assert path.read_bytes() == content, "original Caddy/business files must remain byte-identical"
        assert request("/") == original_root and request("/", head=True) == "302" and request("/app/") == "original-app", "old business must survive"
    finally:
        # Every mutation below rechecks the exact generated name, label and immutable ID.
        try:
            backend = inspect("container", backend_name)
            if backend is not None:
                assert backend_id and backend["Id"] == backend_id and backend["Name"] == "/" + backend_name
                labels = backend["Config"]["Labels"]
                assert backend_name.startswith(prefix + "-") and labels.get(module.OWNER_LABEL) == module.OWNER
                assert labels.get(module.TXN_LABEL) == backend_transaction
                run(["docker", "rm", "-f", backend_id])
        except Exception as error:
            cleanup_errors.append(type(error).__name__ + ": backend cleanup refused/failed")
        try:
            if caddy_id:
                caddy = inspect("container", caddy_id)
                if caddy is not None:
                    assert caddy["Id"] == caddy_id and caddy["Name"] == "/" + caddy_name
                    assert caddy_name.startswith(prefix + "-") and caddy["Config"]["Labels"].get(LABEL) == token
                    run(["docker", "rm", "-f", caddy_id])
        except Exception as error:
            cleanup_errors.append(type(error).__name__ + ": Caddy cleanup refused/failed")
        try:
            if network_id:
                network = inspect("network", network_id)
                if network is not None:
                    assert network["Id"] == network_id and network["Name"] == network_name
                    assert network_name.startswith(prefix + "-") and network["Labels"].get(LABEL) == token
                    assert not network.get("Containers"), "never remove a network with remaining containers"
                    run(["docker", "network", "rm", network_id])
        except Exception as error:
            cleanup_errors.append(type(error).__name__ + ": network cleanup refused/failed")
        assert root.resolve() == root and root.parent == Path(tempfile.gettempdir()).resolve()
        assert root.name.startswith("relay-auto-proxy-docker-") and root.stat().st_uid == os.geteuid()
        if not cleanup_errors:
            shutil.rmtree(root)
        assert not cleanup_errors, "; ".join(cleanup_errors)
    print("DOCKER_INTEGRATION_OK " + mode)


if __name__ == "__main__":
    if os.environ.get("RELAY_DOCKER_INTEGRATION") != "1":
        sys.exit("real Docker fixture requires explicit RELAY_DOCKER_INTEGRATION=1")
    if sys.platform != "linux":
        sys.exit("real Docker fixture requires an isolated Linux CI runner")
    if len(sys.argv) != 4 or sys.argv[2] not in ("success", "validate-rollback"):
        sys.exit("usage: auto-proxy-docker.py <helper> <success|validate-rollback> <identity-json>")
    def interrupted(signum, _frame):
        raise RuntimeError("CI fixture interrupted: " + str(signum))
    signal.signal(signal.SIGTERM, interrupted)
    signal.signal(signal.SIGINT, interrupted)
    scenario(Path(sys.argv[1]).resolve(), sys.argv[2], json.loads(sys.argv[3]))
