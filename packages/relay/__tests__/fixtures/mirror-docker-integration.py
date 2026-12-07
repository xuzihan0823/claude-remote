"""Opt-in CI only: import the official archives through a real local HTTPS mirror."""
import functools
import hashlib
import http.server
import importlib.util
import json
import os
from pathlib import Path
import secrets
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request

if os.environ.get('RELAY_MIRROR_DOCKER_INTEGRATION') != '1':
    raise SystemExit('Requires explicit isolated CI opt-in')
repo = Path(sys.argv[1]).resolve()
artifacts = Path(os.environ['RELAY_MIRROR_ARTIFACTS']).resolve()


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, repo / 'deploy' / 'relay' / file)
    value = importlib.util.module_from_spec(spec)
    sys.modules[name] = value
    spec.loader.exec_module(value)
    return value


builder = load('mirror_builder', 'build-mirror.py')
images = load('mirror_images', 'image-bundle.py')
auto = load('mirror_auto_proxy', 'auto-proxy.py')
publisher = load('mirror_publisher', 'publish-mirror.py')
owner = secrets.token_hex(16)
label = 'io.claude-remote.mirror-integration.owner'
health_name = 'mirror-health-' + owner
adapt_name = 'mirror-adapt-' + owner


def docker(*args, timeout=180):
    process = subprocess.run(['docker', *args], capture_output=True, text=True, timeout=timeout)
    if process.returncode:
        # CI-only diagnostics: commands here carry generated paths and labels
        # only. The Relay secret is passed through an env file, never argv.
        detail = process.stderr.strip()[-600:] if process.stderr.strip() else ''
        raise AssertionError('Isolated Docker integration command failed: ' + args[0] + (': ' + detail if detail else ''))
    return process.stdout.strip()


requests = []
class Handler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_GET(self):
        requests.append(self.path)
        super().do_GET()


with tempfile.TemporaryDirectory(prefix='relay-mirror-docker-') as directory:
    root = Path(directory).resolve()
    certificate = root / 'certificate.pem'
    key = root / 'key.pem'
    subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
                    '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1',
                    '-keyout', str(key), '-out', str(certificate)], check=True,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30)
    key.chmod(0o600)
    served = root / 'served'
    served.mkdir()
    releases = served / 'relay-downloads' / 'releases'
    releases.mkdir(parents=True)
    release = 'ci-' + owner
    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), functools.partial(Handler, directory=str(served)))
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(certificate, key)
    server.socket = context.wrap_socket(server.socket, server_side=True)
    base = 'https://localhost:' + str(server.server_port) + '/relay-downloads/releases/' + release
    output = releases / release
    builder.assemble([artifacts / 'relay-mirror-amd64', artifacts / 'relay-mirror-arm64'], output, base, release)
    manifest_bytes = (output / 'mirror-manifest.json').read_bytes()
    manifest = json.loads(manifest_bytes)
    manifest_sha = hashlib.sha256(manifest_bytes).hexdigest()

    class RecordingRunner(images.Runner):
        def __init__(self):
            self.loads = 0

        def run(self, argv, timeout=30, input_text=None):
            if argv[0] == 'curl':
                assert argv[1] == '-q'
                argv = [*argv[:2], '--cacert', str(certificate), '--noproxy', '*', *argv[2:]]
            if 'load' in argv and 'image' in argv:
                self.loads += 1
            return super().run(argv, timeout=timeout, input_text=input_text)

    # A fresh hosted runner should have neither tag. If it has the exact package
    # cached, remove only those verified, unused references so this tests loading.
    for entry in manifest['images']['amd64'].values():
        for tag in entry['tags']:
            probe = subprocess.run(['docker', 'image', 'inspect', tag], capture_output=True, text=True, timeout=20)
            if probe.returncode:
                continue
            info = json.loads(probe.stdout)[0]
            if info['Id'] == entry['id']:
                assert not docker('container', 'ls', '-aq', '--filter', 'ancestor=' + entry['id'])
                docker('image', 'rm', tag)

    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    runner = RecordingRunner()
    before_temporary = set(Path(tempfile.gettempdir()).glob('claude-remote-images-*'))
    try:
        acquired = images.acquire_images(runner, base, manifest_sha, ('relay', 'caddy'), output=lambda _value: None)
        assert acquired == {name: entry['id'] for name, entry in manifest['images']['amd64'].items()}
        assert runner.loads == 2, 'Both official images must be loaded through the runtime importer'
        archive_requests = [url for url in requests if url.endswith('.tar.gz')]
        assert len(archive_requests) == 2 and all('amd64' in url for url in archive_requests)
        assert not any('github' in url or 'ghcr' in url for url in requests)
        assert images.acquire_images(runner, base, manifest_sha, ('relay', 'caddy'), output=lambda _value: None) == acquired
        assert runner.loads == 2
        assert len([url for url in requests if url.endswith('.tar.gz')]) == 2
        assert set(Path(tempfile.gettempdir()).glob('claude-remote-images-*')) == before_temporary

        env = root / 'health.env'
        env.write_text('RELAY_SECRET=' + secrets.token_hex(32) + '\nRELAY_HOST=0.0.0.0\nRELAY_PORT=8790\n')
        env.chmod(0o600)
        container = docker('run', '--pull', 'never', '-d', '--name', health_name, '--label', label + '=' + owner,
                           '--env-file', str(env), '-p', '127.0.0.1::8790', 'ghcr.io/xuzihan0823/claude-remote-relay:latest')
        port = docker('container', 'inspect', '--format', '{{(index (index .NetworkSettings.Ports "8790/tcp") 0).HostPort}}', container)
        assert port.isdigit()
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        for attempt in range(60):
            try:
                with opener.open('http://127.0.0.1:' + port + '/healthz', timeout=2) as response:
                    assert json.load(response) == {'ok': True, 'version': '0.1.1'}
                break
            except (OSError, TimeoutError):
                time.sleep(0.25)
        else:
            raise AssertionError('Imported Relay did not become healthy')

        native = root / 'native-caddy'
        native.mkdir()
        sites = native / 'sites'
        sites.mkdir()
        (native / 'Caddyfile').write_text('example.com {\n import /etc/caddy/sites/*.caddy\n respond "business" 200\n}\n')
        (sites / publisher.FRAGMENT_NAME).write_text(publisher.FRAGMENT)
        try:
            caddy_state = docker('image', 'inspect', '--format', '{{.Id}} {{.Architecture}} {{json .RepoTags}}', 'caddy:2')
        except AssertionError as error:
            caddy_state = str(error)
        try:
            adapted = json.loads(docker('run', '--pull', 'never', '--rm', '--name', adapt_name,
                                        '--label', label + '=' + owner, '--network', 'none',
                                        '--mount', 'type=bind,src=' + str(native) + ',dst=/etc/caddy,readonly',
                                        'caddy:2', 'caddy', 'adapt', '--config', '/etc/caddy/Caddyfile', '--adapter', 'caddyfile'))
        except AssertionError as error:
            raise AssertionError(str(error) + ' | caddy:2=' + caddy_state) from None
        routes = []
        def collect(value):
            if isinstance(value, dict):
                if value.get('match') == [{'path': ['/relay-downloads/*']}]:
                    routes.append(value)
                for child in value.values():
                    collect(child)
            elif isinstance(value, list):
                for child in value:
                    collect(child)
        collect(adapted)
        assert len(routes) == 1
        auto.check_mirror_route(routes[0])
        print(json.dumps({'runtime_loaded': list(acquired), 'architecture': 'amd64',
                          'archive_downloads': len(archive_requests), 'repeat_used_cache': True,
                          'relay_health': '0.1.1', 'native_caddy_mirror_route': 'accepted'}))
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
        assert not thread.is_alive()
        for candidate in docker('container', 'ls', '-aq', '--filter', 'label=' + label + '=' + owner).splitlines():
            info = json.loads(docker('container', 'inspect', candidate))[0]
            if info['Config']['Labels'].get(label) == owner and info['Name'] in ('/' + health_name, '/' + adapt_name):
                docker('container', 'rm', '-f', info['Id'])
