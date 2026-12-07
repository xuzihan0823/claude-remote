"""Fixture driver for node:test. All Docker/Caddy/curl calls are simulated."""
import importlib.util
import io
import json
import os
from pathlib import Path
import signal
import socket
import stat
import subprocess
import sys
import time

sys.dont_write_bytecode = True
module_path, fixture_root, encoded = sys.argv[1:]
options = json.loads(encoded)
spec = importlib.util.spec_from_file_location("relay_auto_proxy", module_path)
module = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = module
spec.loader.exec_module(module)
root = Path(fixture_root)
legacy = root / "legacy"
sites = legacy / "sites"
backend_dir = root / "backend"
backup_root = root / "backups"
legacy.mkdir(mode=0o700)
sites.mkdir(mode=0o700)
root_file = legacy / "Caddyfile"
root_text = "{$RELAY_DOMAIN} {\n    import /etc/caddy/sites/*.caddy\n    respond 404\n}\n"
if options.get("tls"):
    root_text = ("{\n default_sni {$RELAY_DOMAIN}\n}\n"
                 "(tls-acme) {\n}\n"
                 "(tls-ip) {\n tls {\n issuer acme {\n profile shortlived\n disable_tlsalpn_challenge\n }\n }\n}\n"
                 "(tls-files) {\n tls /certs/fullchain.pem /certs/privkey.pem\n}\n"
                 "{$RELAY_DOMAIN} {\n import tls-{$RELAY_TLS_MODE:acme}\n import /etc/caddy/sites/*.caddy\n respond 404\n}\n")
if options.get("root_text") is not None:
    root_text = options["root_text"]
root_file.write_text(root_text)
root_file.chmod(0o600)
host_etc = root / "host-etc-caddy"
host_etc.mkdir(mode=0o755)
host_caddyfile = host_etc / "Caddyfile"
host_caddy_text = options.get("host_caddy_text", "app.example.com {\n    reverse_proxy 127.0.0.1:3000\n}\n")
host_caddyfile.write_text(host_caddy_text)
host_caddyfile.chmod(0o644)
if options.get("restricted_group"):
    group = 12345 if os.geteuid() == 0 else next(group for group in os.getgroups() if group != os.getegid())
    os.chown(host_caddyfile, -1, group)
    host_caddyfile.chmod(0o640)
original_host_caddy_group = host_caddyfile.stat().st_gid
business_file = sites / "business.caddy"
business_text = options.get("business", "handle / {\n reverse_proxy app:8080\n}\nhandle /app* {\n reverse_proxy app:8080\n}\nhandle_path /files* {\n reverse_proxy files:8080\n}\n")
business_file.write_text(business_text)
business_file.chmod(0o600)
if options.get("mirror_fragment"):
    mirror_text = module.MIRROR_TEXT
    if options["mirror_fragment"] == "root":
        mirror_text = mirror_text.replace(module.MIRROR_ROOT, "/private")
    if options["mirror_fragment"] == "prefix":
        mirror_text = mirror_text.replace("/relay-downloads/*", "/agent*")
    mirror_file = sites / options.get("mirror_filename", module.MIRROR_FRAGMENT)
    mirror_file.write_text(mirror_text)
    mirror_file.chmod(0o600)
    if options.get("mirror_directory", True):
        (sites / module.MIRROR_NAME).mkdir(mode=0o755)
if options.get("unknown_fragment"):
    (sites / module.FRAGMENT_NAME).write_text("# private configuration\nrespond 404\n")
if options.get("unknown_file"):
    (sites / "unknown.txt").write_text("private-value-must-not-leak")
if options.get("unsafe_mode"):
    business_file.chmod(0o666)
if options.get("symlink"):
    business_file.unlink()
    business_file.symlink_to(root_file)

CADDY_ID = "c" * 64
BACKEND_ID = "b" * 64
NETWORK_ID = "d" * 64
SECOND_NETWORK_ID = "e" * 64
SECRET = "a" * 64
calls = []
image_fixture = None
if options.get("mirror"):
    image_spec = importlib.util.spec_from_file_location("image_bundle_fixture", Path(__file__).with_name("image-bundle-fixture.py"))
    image_module = importlib.util.module_from_spec(image_spec)
    image_spec.loader.exec_module(image_module)
    image_fixture = image_module.ImageFixture(module.load_image_bundle(), options.get("image_options", {}))


def network(name="shared", identifier=NETWORK_ID):
    return {"Id": identifier, "Name": name, "Driver": "bridge", "Scope": "local", "Internal": False,
            "Ingress": False, "Containers": {CADDY_ID: {"Name": "legacy-caddy-1"}}}


def container_backend(secret=SECRET, labels=None, connected=True):
    return {"Id": BACKEND_ID, "Name": "/" + module.BACKEND,
            "Path": "docker-entrypoint.sh", "Args": ["node", "dist/relay.mjs"],
            "Config": {"Image": module.IMAGE, "Entrypoint": ["docker-entrypoint.sh"], "Cmd": ["node", "dist/relay.mjs"],
                       "Labels": labels or {}, "Env": [f"RELAY_SECRET={secret}", "RELAY_HOST=0.0.0.0", "RELAY_PORT=8790", "NODE_ENV=production"]},
            "HostConfig": {"PortBindings": {"8790/tcp": [{"HostIp": "127.0.0.1", "HostPort": "8790"}]}, "Privileged": False},
            "Mounts": [], "State": {"Running": True},
            "NetworkSettings": {"Networks": {"shared": {"NetworkID": NETWORK_ID, "Aliases": [module.BACKEND]}} if connected else {"bridge": {"NetworkID": "f" * 64}}}}


class FakeRunner(module.Runner):
    def __init__(self):
        self.caddy = {"Id": CADDY_ID, "Name": "/legacy-caddy-1", "Path": "caddy",
                      "Args": ["run", "--config", module.CADDYFILE, "--adapter", "caddyfile"],
                      "Config": {"Labels": {"com.docker.compose.service": "caddy", "com.docker.compose.project.working_dir": str(legacy)},
                                 "Env": ["RELAY_DOMAIN=example.com", "RELAY_TLS_MODE=acme", "PRIVATE_VALUE=private-value-must-not-leak"]},
                      "HostConfig": {}, "State": {"Running": True},
                      "Mounts": [{"Type": "bind", "Source": str(root_file), "Destination": module.CADDYFILE},
                                 {"Type": "bind", "Source": str(sites), "Destination": "/etc/caddy/sites"}],
                      "NetworkSettings": {"Networks": {"shared": {"NetworkID": NETWORK_ID}},
                                          "Ports": {"443/tcp": [{"HostIp": "0.0.0.0", "HostPort": "443"}, {"HostIp": "::", "HostPort": "443"}]}}}
        if options.get("bad_command"):
            self.caddy["Args"] += ["--watch"]
        if options.get("no_bind"):
            self.caddy["Mounts"][1]["Type"] = "volume"
        if options.get("no_domain"):
            self.caddy["Config"]["Env"] = []
        if options.get("bad_ports"):
            self.caddy["NetworkSettings"]["Ports"]["443/tcp"][1]["HostPort"] = "8443"
        if options.get("external_docker_caddy"):
            self.caddy["Name"] = "/web-caddy"
            self.caddy["Config"]["Labels"] = {"com.docker.compose.service": "caddy", "com.docker.compose.project.working_dir": "/srv/web"}
            self.caddy["Config"]["Image"] = "caddy:2"
            self.caddy["Config"]["Env"] = []
            if options.get("dir_mount"):
                self.caddy["Mounts"] = [{"Type": "bind", "Source": str(legacy), "Destination": "/etc/caddy"}]
            else:
                self.caddy["Mounts"] = [{"Type": "bind", "Source": str(root_file), "Destination": module.CADDYFILE}]
            if options.get("host_net"):
                self.caddy["HostConfig"] = {"NetworkMode": "host"}
                self.caddy["NetworkSettings"] = {"Networks": {"host": {"NetworkID": "h" * 64}}, "Ports": {}}
        self.networks = {NETWORK_ID: network()}
        if options.get("ambiguous_network"):
            self.caddy["NetworkSettings"]["Networks"]["other"] = {"NetworkID": SECOND_NETWORK_ID}
            self.networks[SECOND_NETWORK_ID] = network("other", SECOND_NETWORK_ID)
        if options.get("builtin_network"):
            self.caddy["NetworkSettings"]["Networks"] = {"bridge": {"NetworkID": NETWORK_ID}}
            self.networks[NETWORK_ID]["Name"] = "bridge"
        self.backend = None
        self.failures = {}
        self.caddy_inspect_count = 0
        self.captured_diagnostic = None
        self.failure_message = None
        self.original_head = options.get("head_status", "200")
        self.head_count = 0
        if options.get("reuse"):
            backend_dir.mkdir(mode=0o700)
            (backend_dir / "relay.env").write_text(f"RELAY_SECRET={SECRET}\n" + ("" if options.get("secret_only") else "RELAY_HOST=0.0.0.0\nRELAY_PORT=8790\n"))
            (backend_dir / "relay.env").chmod(0o600)
            self.backend = container_backend(connected=not options.get("needs_connect"))
            if not options.get("needs_connect"):
                self.networks[NETWORK_ID]["Containers"][BACKEND_ID] = {"Name": module.BACKEND}
            if options.get("wrong_key"):
                self.backend["Config"]["Env"][0] = "RELAY_SECRET=" + "f" * 64
            if options.get("wrong_image"):
                self.backend["Config"]["Image"] = "example.com/unknown:latest"
            if options.get("existing_fragment"):
                (sites / module.FRAGMENT_NAME).write_text(module.fragment_text())
                (sites / module.FRAGMENT_NAME).chmod(0o600)
        if options.get("unknown_backend_dir"):
            backend_dir.mkdir(mode=0o700)
            (backend_dir / "relay.env").write_text("private-value-must-not-leak")

    def check_loopback_port(self, port):
        return not options.get("port_busy")

    def fail(self, stage):
        count = self.failures.get(stage, 0)
        self.failures[stage] = count + 1
        if options.get("signal") == stage and count == 0:
            signal.raise_signal(getattr(signal, options.get("signal_name", "SIGTERM")))
        if options.get("keyboard") == stage and count == 0:
            raise KeyboardInterrupt()
        if options.get("unknown_failure") == stage and count == 0:
            raise RuntimeError("private-value-must-not-leak")
        if options.get("runner_failure") == stage and count == 0:
            script = "import sys; sys.stdout.write('stdout-must-not-be-retained'); sys.stderr.write('private-value-must-not-leak\\nRELAY_SECRET=' + 'f' * 64); sys.exit(19)"
            try:
                module.Runner().run([sys.executable, "-c", script])
            except module.Failure as error:
                self.captured_diagnostic = error.diagnostic
                self.failure_message = str(error)
                raise
        if options.get("fail") == stage and (count == 0 or options.get("rollback_fail")):
            raise module.Failure("模拟本机命令执行失败", diagnostic="private-value-must-not-leak")

    def run(self, argv, timeout=30, input_text=None):
        calls.append(argv)
        if image_fixture is not None and (argv[:2] == ["docker", "--host"] or (argv[0] == "curl" and "--url" in argv)):
            if "load" in argv:
                self.fail("load")
            result = image_fixture.run(argv, timeout, input_text)
            if "load" in argv and options.get("mutate_load"):
                business_file.write_text(business_text + "# external change during image load\n")
            return result
        if argv[0] == "curl":
            if "--head" in argv:
                self.head_count += 1
                if options.get("head_changed") and self.head_count > 1:
                    return "500"
                return self.original_head
            if argv[-1].startswith("http://"):
                self.fail("backend_health")
                if options.get("fail") == "backend_health":
                    raise module.Failure("health failed")
            else:
                self.fail("https_health")
                if options.get("fail") == "https_health":
                    raise module.Failure("health failed")
            return json.dumps({"ok": True, "version": "0.1.1"})
        if argv[:3] == ["docker", "context", "inspect"]:
            return json.dumps([{"Endpoints": {"docker": {"Host": "unix:///var/run/docker.sock"}}}])
        if argv[:2] == ["systemctl", "is-active"]:
            if options.get("host_caddy_active"):
                return "active\n"
            raise module.Failure("inactive")
        if argv[:2] == ["systemctl", "reload"]:
            self.fail("reload")
            return ""
        if argv[0] == "/fake/caddy":
            verb = argv[1]
            if verb == "adapt":
                existing_hosts = options.get("host_adapted_hosts", ["app.example.com"])
                routes = [{"match": [{"host": [h]}], "handle": []} for h in existing_hosts]
                return json.dumps({"apps": {"http": {"servers": {"srv0": {"listen": [":443"], "routes": routes}}}}})
            self.fail(verb)
            return ""
        if argv[:2] == ["docker", "ps"]:
            if options.get("no_candidate") or options.get("host_caddy_active"):
                return ""
            return CADDY_ID + ("\n" + "a" * 64 if options.get("multiple_candidates") else "")
        if argv[:3] == ["docker", "container", "ls"]:
            return self.backend["Id"] if self.backend else ""
        if argv[:3] == ["docker", "container", "inspect"]:
            identifier = argv[3]
            value = self.caddy if identifier == CADDY_ID else self.backend
            if value is None or value["Id"] != identifier:
                raise module.Failure("missing mock container")
            if identifier == CADDY_ID:
                self.caddy_inspect_count += 1
                value = json.loads(json.dumps(value))
                if options.get("reorder_mounts") and self.caddy_inspect_count % 2 == 0:
                    value["Mounts"].reverse()
            return json.dumps([value])
        if argv[:3] == ["docker", "network", "inspect"]:
            return json.dumps([self.networks[argv[3]]])
        if argv[:2] == ["docker", "exec"]:
            verb = argv[4]
            if verb == "adapt":
                if options.get("external_docker_caddy"):
                    existing_hosts = options.get("docker_adapted_hosts", ["app.example.com"])
                    routes = [{"match": [{"host": [h]}], "handle": []} for h in existing_hosts]
                    return json.dumps({"apps": {"http": {"servers": {"srv0": {"listen": [":443"], "routes": routes}}}}})
                routes = [{"match": [{"host": ["example.com"]}], "handle": []}]
                if options.get("mirror_fragment") or options.get("adapted_mirror"):
                    mirror_route = {"match": [{"path": ["/relay-downloads/*"]}], "handle": [{"handler": "subroute", "routes": [
                        {"handle": [{"handler": "rewrite", "strip_path_prefix": "/relay-downloads"}]},
                        {"handle": [{"handler": "vars", "root": module.MIRROR_ROOT}, {"handler": "file_server", "hide": ([module.CADDYFILE, "/etc/caddy/sites/" + module.MIRROR_FRAGMENT] if options.get("adapted_mirror") == "caddy-hide" else [module.CADDYFILE, "/etc/caddy/sites/other.caddy"] if options.get("adapted_mirror") == "caddy-hide-extra" else [module.CADDYFILE])}]}]}], "terminal": True}
                    if options.get("adapted_mirror") == "root":
                        mirror_route["handle"][0]["routes"][1]["handle"][0]["root"] = "/private"
                    if options.get("adapted_mirror") == "prefix":
                        mirror_route["handle"][0]["routes"][0]["handle"][0]["strip_path_prefix"] = "/agent"
                    if options.get("adapted_mirror") == "path":
                        mirror_route["match"] = [{"path": ["/agent*"]}]
                    if options.get("adapted_mirror") == "extra":
                        mirror_route["handle"][0]["routes"][1]["handle"][1]["browse"] = {}
                    routes[0]["handle"].append(mirror_route)
                if options.get("adapted_business_rewrite"):
                    routes[0]["handle"].append({"match": [{"path": ["/files*"]}], "handle": [{"handler": "subroute", "routes": [
                        {"handle": [{"handler": "rewrite", "strip_path_prefix": options["adapted_business_rewrite"]}]},
                        {"handle": [{"handler": "reverse_proxy", "upstreams": [{"dial": "files:8080"}]}]}]}], "terminal": True})
                if options.get("adapted_conflict"):
                    routes[0]["handle"] = [{"match": [{"path": ["/agent*"]}]}]
                if options.get("adapted_unknown_http_matcher"):
                    key = options["adapted_unknown_http_matcher"]
                    routes[0]["handle"] = [{"match": [{key: ["example.com"]}]}]
                server = {"listen": [":443"], "routes": routes}
                apps = {"http": {"servers": {"srv0": server}}}
                if options.get("tls"):
                    # Standard Caddy files-mode output: TLS policy match is a dict,
                    # while HTTP route match is an array of request matcher sets.
                    server["tls_connection_policies"] = [{"match": {"sni": ["example.com"]},
                                                          "certificate_selection": {"any_tag": ["cert0"]}}]
                    apps["tls"] = {"certificates": {"load_files": [{"certificate": "/certs/fullchain.pem",
                                                                      "key": "/certs/privkey.pem", "tags": ["cert0"]}]}}
                return json.dumps({"apps": apps})
            self.fail(verb)
            if verb == "validate" and options.get("mutate_validate") and self.failures[verb] == 1:
                fragment = sites / module.FRAGMENT_NAME
                fragment.unlink()
                fragment.write_text("# external replacement; do not load or delete\nrespond 404\n")
                fragment.chmod(0o600)
            return ""
        if argv[:2] == ["docker", "pull"]:
            self.fail("pull")
            if options.get("mutate_pull"):
                business_file.write_text(business_text + "# external change during pull\n")
            return ""
        if argv[:2] == ["docker", "create"]:
            if options.get("create_cache_missing"):
                assert "--pull=never" in argv
                raise module.Failure("镜像缓存已变化，禁止拉取")
            secret = dict(line.split("=", 1) for line in (backend_dir / "relay.env").read_text().splitlines())["RELAY_SECRET"]
            labels = {}
            has_network = False
            for index, word in enumerate(argv):
                if word == "--label":
                    key, value = argv[index + 1].split("=", 1)
                    labels[key] = value
                if word == "--network":
                    has_network = True
            self.backend = container_backend(secret, labels, connected=has_network)
            if image_fixture is not None:
                arch = image_fixture.module.ARCHES[options.get("image_options", {}).get("arch", "x86_64")]
                self.backend["Image"] = ("sha256:" + "0" * 64 if options.get("create_cache_mismatch")
                                         else image_fixture.manifest["images"][arch]["relay"]["id"])
            self.backend["State"]["Running"] = False
            if has_network:
                self.networks[NETWORK_ID]["Containers"][BACKEND_ID] = {"Name": module.BACKEND}
            self.fail("create")
            return BACKEND_ID
        if argv[:2] == ["docker", "start"]:
            self.backend["State"]["Running"] = True
            self.fail("start")
            return BACKEND_ID
        if argv[:3] == ["docker", "network", "connect"]:
            self.backend["NetworkSettings"]["Networks"]["shared"] = {"NetworkID": NETWORK_ID, "Aliases": [module.BACKEND]}
            self.networks[NETWORK_ID]["Containers"][BACKEND_ID] = {"Name": module.BACKEND}
            self.fail("network")
            return ""
        if argv[:3] == ["docker", "network", "disconnect"]:
            del self.backend["NetworkSettings"]["Networks"]["shared"]
            del self.networks[NETWORK_ID]["Containers"][BACKEND_ID]
            return ""
        if argv[:2] == ["docker", "rm"]:
            self.fail("rm")
            self.backend = None
            self.networks[NETWORK_ID]["Containers"].pop(BACKEND_ID, None)
            return ""
        raise RuntimeError("Unexpected mock call: " + repr(argv))


class Terminal:
    def __init__(self, runner):
        self.runner = runner
        self.output = ""

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False

    def write(self, text):
        self.output += text

    def flush(self):
        pass

    def readline(self, _limit):
        if options.get("mutate_confirm") == "file":
            root_file.write_text(root_text + "# changed during confirmation\n")
        if options.get("mutate_confirm") == "container":
            self.runner.caddy["Config"]["Env"].append("CHANGED=1")
        if options.get("mutate_confirm") == "mount_source":
            self.runner.caddy["Mounts"][0]["Source"] = str(legacy / "replacement-Caddyfile")
        if options.get("mutate_confirm") == "mount_destination":
            self.runner.caddy["Mounts"][0]["Destination"] = "/etc/caddy/other-Caddyfile"
        if options.get("mutate_confirm") == "command":
            self.runner.caddy["Args"].append("--watch")
        if options.get("mutate_confirm") == "mirror_directory":
            (sites / module.MIRROR_NAME).rename(root / "previous-mirror-directory")
            (sites / module.MIRROR_NAME).mkdir(mode=0o755)
        if options.get("mutate_confirm") == "mirror_fragment":
            (sites / module.MIRROR_FRAGMENT).write_text(module.MIRROR_TEXT.replace(module.MIRROR_ROOT, "/private"))
        if options.get("signal") == "confirmation":
            signal.raise_signal(signal.SIGTERM)
        return options.get("answer", "y\n")


runner = FakeRunner()
terminal = Terminal(runner)
output = io.StringIO()
original_sources = {str(path.relative_to(root)): path.read_text() for path in [root_file, business_file, host_caddyfile]}


def create_engine():
    return module.AutoProxy(legacy, runner=runner, backend_dir=backend_dir, backup_root=backup_root,
                            safety_root=root, tty_factory=lambda: terminal, output=output, health_timeout=0,
                            mode=options.get("mode", "legacy"),
                            requested_domain=options.get("requested_domain"),
                            host_caddyfile=host_caddyfile,
                            caddy_bin="/fake/caddy" if options.get("host_caddy_active") else None,
                            mirror_base=options.get("mirror_base", "https://mirror.example.com/releases/v1" if image_fixture else ""),
                            mirror_sha256=options.get("mirror_sha", image_fixture.sha if image_fixture else ""))


status = create_engine().execute()
statuses = [status]
first_secret = (backend_dir / "relay.env").read_text() if (backend_dir / "relay.env").exists() else None
first_id = runner.backend["Id"] if runner.backend else None
if options.get("repeat") and status == 0:
    if options.get("repeat_without_mirror"):
        options["mirror_base"] = ""
        options["mirror_sha"] = ""
    statuses.append(create_engine().execute())

tty_read = tty_written = tty_error = None
tty_fd_closed = None
if options.get("raw_tty"):
    left, right = socket.socketpair()
    right.settimeout(2)
    original_open = module.os.open
    opened_fd = None
    def open_tty(path, flags):
        global opened_fd
        if path != "/dev/tty" or flags != os.O_RDWR | os.O_NOCTTY:
            raise RuntimeError("unexpected terminal open")
        opened_fd = os.dup(left.fileno())
        return opened_fd
    try:
        module.os.open = open_tty
        proxy = module.AutoProxy(legacy)
        with proxy.tty_factory() as stream:
            right.sendall(b"y\n")
            tty_read = stream.readline(32)
            stream.write("plan\n")
            stream.flush()
            tty_written = right.recv(1024).decode()
        try:
            os.fstat(opened_fd)
            tty_fd_closed = False
        except OSError:
            tty_fd_closed = True
    except Exception as error:
        tty_error = type(error).__name__
    finally:
        module.os.open = original_open
        left.close()
        right.close()

runner_timed_out = None
marker_exists = None
if options.get("runner_cleanup"):
    marker = root / "orphan-marker"
    child_script = f"import time; from pathlib import Path; time.sleep(0.7); Path({str(marker)!r}).write_text('orphan')"
    parent_script = f"import subprocess, sys, time; subprocess.Popen([sys.executable, '-c', {child_script!r}]); "
    parent_script += "time.sleep(30)" if options["runner_cleanup"] == "active_parent" else "sys.exit(0)"
    runner_timed_out = False
    try:
        module.Runner().run([sys.executable, "-c", parent_script], timeout=0.15)
    except subprocess.TimeoutExpired:
        runner_timed_out = True
    time.sleep(0.9)
    marker_exists = marker.exists()

files = {}
permissions = {}
for path in root.rglob("*"):
    permissions[str(path.relative_to(root))] = stat.S_IMODE(path.lstat().st_mode)
    if path.is_file() and not path.is_symlink():
        files[str(path.relative_to(root))] = path.read_text()

print(json.dumps({"statuses": statuses, "output": output.getvalue(), "terminal": terminal.output,
                  "calls": calls, "files": files, "permissions": permissions, "original_sources": original_sources,
                  "hostCaddyGroup": host_caddyfile.stat().st_gid, "originalHostCaddyGroup": original_host_caddy_group,
                  "backendExists": runner.backend is not None,
                  "backendId": runner.backend["Id"] if runner.backend else None,
                  "backendNetworks": list(runner.backend["NetworkSettings"]["Networks"]) if runner.backend else [],
                  "firstSecretFile": first_secret, "firstBackendId": first_id,
                  "backupExists": backup_root.exists(), "runnerTimedOut": runner_timed_out, "markerExists": marker_exists,
                  "ttyRead": tty_read, "ttyWritten": tty_written, "ttyError": tty_error, "ttyFdClosed": tty_fd_closed,
                  "runnerDiagnostic": runner.captured_diagnostic, "runnerFailureMessage": runner.failure_message,
                  "mirrorTemps": [p for p in image_fixture.download_roots if Path(p).exists()] if image_fixture else []}))
