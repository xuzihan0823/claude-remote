import base64
import gzip
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import signal
import sys
import tempfile

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('mirror_publisher', sys.argv[1])
module = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = module
spec.loader.exec_module(module)
option = json.loads(sys.argv[2])
builder_spec = importlib.util.spec_from_file_location('mirror_builder', Path(sys.argv[1]).with_name('build-mirror.py'))
builder = importlib.util.module_from_spec(builder_spec)
builder_spec.loader.exec_module(builder)
source_dir = Path(sys.argv[1]).resolve().parent

with tempfile.TemporaryDirectory(prefix='relay-mirror-publish-test-') as directory:
    root = Path(directory).resolve()
    sites = root / 'sites'
    sites.mkdir(mode=0o755)
    config = root / 'Caddyfile'
    config.write_text('example.com {\n import /etc/caddy/sites/*.caddy\n respond 404\n}\n')
    business = sites / 'business.caddy'
    business.write_text('handle /app* { respond "original-app" 200 }\n')
    original_root = config.read_bytes()
    original_business = business.read_bytes()
    bundle = root / 'bundle'
    bundle.mkdir(mode=0o755)
    (bundle / 'images').mkdir(mode=0o755)
    manifest = {'schema': 1, 'release': 'release-test', 'relay_version': '0.1.1', 'images': {}}
    for arch in ('amd64', 'arm64'):
        manifest['images'][arch] = {}
        for component in ('relay', 'caddy'):
            file = 'images/' + component + '-linux-' + arch + '.tar.gz'
            body = (component + '-' + arch + '-official-test-image').encode()
            (bundle / file).write_bytes(body)
            tags = builder.tags_for(component)
            manifest['images'][arch][component] = {'file': file, 'size': len(body), 'sha256': hashlib.sha256(body).hexdigest(), 'id': 'sha256:' + 'a' * 64, 'tags': tags}
    manifest_mode = option.get('manifest_mode')
    if manifest_mode == 'extra':
        manifest['unexpected'] = True
    if manifest_mode == 'entry-extra':
        manifest['images']['amd64']['relay']['unexpected'] = True
    if manifest_mode == 'bool-schema':
        manifest['schema'] = True
    manifest_bytes = builder.canonical(manifest)
    if manifest_mode == 'noncanonical':
        manifest_bytes += b'\n'
    if manifest_mode == 'duplicate':
        manifest_bytes = manifest_bytes.replace(b'"schema":1', b'"schema":1,"schema":1')
    if manifest_mode == 'large':
        manifest_bytes += b' ' * 65536
    (bundle / 'mirror-manifest.json').write_bytes(manifest_bytes)
    base = 'https://example.com/relay-downloads'
    checksum = hashlib.sha256(manifest_bytes).hexdigest()
    wrapper = builder.make_wrapper(source_dir, base + '/releases/release-test', checksum)
    wrapper_mode = option.get('wrapper_mode')
    if wrapper_mode == 'comment':
        wrapper = '#!/bin/bash\n# ' + base + '/releases/release-test\n# ' + checksum + '\nexit 0\n'
    if wrapper_mode == 'base':
        wrapper = wrapper.replace("BASE = '" + base, "BASE = 'https://other.example.com/relay-downloads")
    if wrapper_mode == 'sha':
        wrapper = wrapper.replace("SHA = '" + checksum, "SHA = '" + '0' * 64)
    if wrapper_mode == 'allowed':
        wrapper = wrapper.replace("'image-bundle.py', ", '')
    if wrapper_mode in ('payload', 'expanded-payload', 'gzip-variant'):
        payload = {name: base64.b64encode((source_dir / name).read_bytes()).decode() for name in builder.PAYLOAD_FILES}
        if wrapper_mode == 'payload':
            payload['install.sh'] = base64.b64encode(b'#!/bin/bash\nexit 0\n').decode()
        if wrapper_mode == 'expanded-payload':
            payload['install.sh'] = 'A' * (33 * 1024 * 1024)
        encoded = base64.b64encode(gzip.compress(builder.canonical(payload), mtime=123)).decode()
        begin = wrapper.index('PAYLOAD = ')
        end = wrapper.index('\n', begin)
        wrapper = wrapper[:begin] + 'PAYLOAD = ' + repr(encoded) + wrapper[end:]
    if wrapper_mode == 'extra-shell':
        wrapper += 'echo injected\n'
    (bundle / 'install.sh').write_text(wrapper)
    state = root / 'state'
    public = sites / module.PUBLIC_DIRECTORY
    fragment = sites / module.FRAGMENT_NAME
    calls = []
    once = set()

    def raise_once(stage):
        if stage not in once and option.get('signal_stage') == stage:
            once.add(stage)
            signal.raise_signal(getattr(signal, option.get('signal_name', 'SIGTERM')))

    class FakeRunner:
        def run(self, argv, timeout=30):
            calls.append(argv)
            if argv[:3] == ['docker', 'container', 'inspect']:
                value = {'Id': 'c' * 64, 'State': {'Running': True}, 'Path': 'caddy',
                         'Args': ['run', '--config', '/etc/caddy/Caddyfile', '--adapter', 'caddyfile'],
                         'Mounts': [{'Destination': '/etc/caddy/Caddyfile', 'Source': str(config), 'Type': 'bind'},
                                    {'Destination': '/etc/caddy/sites', 'Source': str(sites), 'Type': 'bind'}]}
                return json.dumps([value])
            if argv[:2] == ['docker', 'exec']:
                if 'adapt' in argv:
                    routes = [{'match': [{'path': ['/app*']}], 'handle': [{'handler': 'static_response', 'body': 'original-app'}]}]
                    if fragment.exists():
                        managed = {'match': [{'path': ['/relay-downloads/*']}], 'handle': [{'handler': 'subroute', 'routes': [
                            {'handle': [{'handler': 'rewrite', 'strip_path_prefix': '/relay-downloads'}]},
                            {'handle': [{'handler': 'vars', 'root': '/etc/caddy/sites/claude-remote-relay-mirror'},
                                        {'handler': 'file_server', 'hide': ['/etc/caddy/Caddyfile']}]}]}], 'terminal': True}
                        if option.get('adapted_mirror') == 'root':
                            managed['handle'][0]['routes'][1]['handle'][0]['root'] = '/private'
                        routes.append(managed)
                        if option.get('adapted_mirror') == 'duplicate':
                            routes.append(managed)
                    if option.get('route_conflict'):
                        routes.append({'match': [{'path': [option.get('conflict_path', '/relay-downloads/*')]}], 'handle': [{'handler': 'static_response'}]})
                    return json.dumps({'apps': {'http': {'servers': {'srv0': {'routes': [{'match': [{'host': ['example.com']}], 'handle': [{'handler': 'subroute', 'routes': routes}]}]}}}}})
                if 'validate' in argv:
                    raise_once('validate')
                    if option.get('external_root'):
                        config.write_text(config.read_text() + '# external edit\n')
                    if option.get('external_entry'):
                        (public / 'install.sh').write_text('external-user-entry')
                    if option.get('external_state'):
                        (state / 'state.json').write_text('{"external":"preserve-user-data"}')
                    if option.get('validate_failure'):
                        raise module.PublishError('injected native validation failure')
                    return ''
                if 'reload' in argv:
                    raise_once('reload')
                    if option.get('reload_failure') and 'reload_failure' not in once:
                        once.add('reload_failure')
                        raise module.PublishError('injected native reload failure')
                    return ''
            if argv[0] == 'curl':
                raise_once('probe')
                if option.get('probe_failure'):
                    raise module.PublishError('injected HTTPS verification failure')
                suffix = argv[-1].split('/relay-downloads/', 1)[1]
                if option.get('latest_failure') and suffix == 'install.sh':
                    raise module.PublishError('injected latest entry failure')
                return (public / suffix).read_text()
            raise AssertionError('Unexpected fake command category: ' + ' '.join(argv[:2]))

    original_write = module.atomic_write
    def observed_write(path, data, *args, **kwargs):
        result = original_write(path, data, *args, **kwargs)
        stage = ('fragment' if path.name == module.FRAGMENT_NAME else
                 'entry' if path.name == 'install.sh' else
                 'committed' if path.name == 'state.json' and b'complete' in data else 'preparing')
        if stage == 'preparing' and path.name == 'state.json':
            record = json.loads(data)
            if record.get('releases_identity') is not None:
                stage = 'releases-created'
            elif record.get('public_identity') is not None:
                stage = 'public-created'
        raise_once(stage)
        return result
    module.atomic_write = observed_write
    original_unchanged = module.Publisher.unchanged
    def observed_unchanged(self):
        result = original_unchanged(self)
        if option.get('replace_public') and 'replace_public' not in once:
            once.add('replace_public')
            foreign = root / 'foreign'
            foreign.mkdir()
            (foreign / 'user-file').write_text('preserve-user-data')
            if option['replace_public'] == 'symlink':
                public.symlink_to(foreign, target_is_directory=True)
            else:
                public.mkdir()
                (public / 'user-file').write_text('preserve-user-data')
        return result
    module.Publisher.unchanged = observed_unchanged

    if option.get('bad_sha'):
        (bundle / 'images' / 'relay-linux-amd64.tar.gz').write_bytes(b'corrupt')
    if option.get('unmanaged_public'):
        public.mkdir()
        (public / 'user-file').write_text('preserve-user-data')
    if option.get('unknown_fragment'):
        fragment.write_text('handle /other { respond "user-owned" }\n')
    if option.get('bundle_symlink'):
        (bundle / 'install.sh').unlink()
        (bundle / 'install.sh').symlink_to(config)
    error = None
    result = None
    status = 0
    retry_error = None
    original_state = None
    def publish():
        publisher = module.Publisher(bundle, option.get('base', base), 'c' * 64, runner=FakeRunner(), state_dir=state)
        return publisher.plan() if option.get('plan_only') else publisher.apply()
    try:
        result = publish()
        if (state / 'state.json').exists():
            original_state = (state / 'state.json').read_bytes()
        if option.get('repeat') or option.get('repeat_fault'):
            fault = option.get('repeat_fault')
            release_dir = public / 'releases' / 'release-test'
            if fault == 'route':
                option['route_conflict'] = True
            if fault in ('root', 'duplicate'):
                option['adapted_mirror'] = fault
            if fault == 'unknown':
                (release_dir / 'user-file').write_text('preserve-user-data')
            if fault == 'directory':
                (release_dir / 'unknown').mkdir()
            if fault == 'symlink':
                (release_dir / 'user-file').symlink_to(config)
            if fault == 'hardlink':
                os.link(config, release_dir / 'user-file')
            if fault == 'changed':
                (release_dir / 'install.sh').write_text('changed immutable release')
            if fault in ('public-replaced', 'releases-replaced'):
                replaced = public if fault == 'public-replaced' else public / 'releases'
                previous = root / ('previous-' + replaced.name)
                assert replaced.is_absolute() and replaced.resolve() == replaced
                assert previous.parent == root and not previous.exists()
                replaced.rename(previous)
                replaced.mkdir(mode=0o755)
                (replaced / 'user-file').write_text('preserve-user-data')
            if fault == 'identity-missing':
                record = json.loads((state / 'state.json').read_text())
                record.pop('public_identity', None)
                record.pop('releases_identity', None)
                (state / 'state.json').write_bytes(builder.canonical(record))
                original_state = (state / 'state.json').read_bytes()
            result = publish()
        if option.get('entry_symlink'):
            entry = public / 'install.sh'
            entry.unlink()
            entry.symlink_to(config)
            module.Publisher(bundle, base, 'c' * 64, runner=FakeRunner(), state_dir=state).plan()
    except BaseException as failure:
        if not isinstance(failure, (module.PublishError, OSError, ValueError, KeyboardInterrupt)) and type(failure).__name__ != 'Cancelled':
            raise
        error = str(failure) or type(failure).__name__
        status = 128 + getattr(failure, 'signum', signal.SIGINT) if type(failure).__name__ == 'Cancelled' or isinstance(failure, KeyboardInterrupt) else 1
        if option.get('retry'):
            option.pop('validate_failure', None)
            option.pop('reload_failure', None)
            option.pop('probe_failure', None)
            try:
                publish()
            except (module.PublishError, OSError, ValueError) as retry_failure:
                retry_error = str(retry_failure)
    entry = public / 'install.sh'
    state_file = state / 'state.json'
    state_value = json.loads(state_file.read_text()) if state_file.exists() else None
    print(json.dumps({'error': error, 'result': result, 'status': status, 'retry_error': retry_error, 'calls': calls,
                      'root_unchanged': config.read_bytes() == original_root,
                      'business_unchanged': business.read_bytes() == original_business,
                      'fragment': fragment.read_text() if fragment.is_file() else None,
                      'public_exists': public.exists(), 'state_exists': state_file.exists(), 'state_value': state_value,
                      'entry_exists': entry.exists(), 'entry_value': entry.read_text() if entry.is_file() and not entry.is_symlink() else None,
                      'entry_is_symlink': entry.is_symlink(),
                      'foreign_releases': (root / 'foreign' / 'releases').exists(),
                      'state_unchanged': original_state == state_file.read_bytes() if original_state is not None else None,
                      'unmanaged_value': next((p.read_text() for p in (public / 'user-file', public / 'releases' / 'user-file') if p.exists()), None),
                      'staging_leftovers': [p.name for p in sites.glob('.relay-mirror-stage-*')]}))
