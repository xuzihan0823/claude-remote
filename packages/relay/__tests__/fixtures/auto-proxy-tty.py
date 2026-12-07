"""Exercise the production /dev/tty factory in a real controlling terminal."""
import errno
import fcntl
import json
import os
import pty
import select
import signal
import subprocess
import sys
import termios
import time

helper, answer = sys.argv[1], json.loads(sys.argv[2])
child = r'''
import importlib.util, sys
from pathlib import Path
from types import SimpleNamespace
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("relay_auto_proxy_tty", sys.argv[1])
module = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = module
spec.loader.exec_module(module)
plan = SimpleNamespace(caddy={"Name": "/example-caddy", "Id": "c" * 64},
                       network={"Name": "example-network", "Id": "d" * 64},
                       url="https://example.com", backend=None,
                       fragment=Path("/example/sites/claude-remote-relay.caddy"), snapshots={})
# Do not inject tty_factory: this must use the production /dev/tty code path.
proxy = module.AutoProxy(Path("/example"))
print("AUTO_PROXY_CONFIRM=" + str(proxy.confirm(plan)).lower(), flush=True)
'''
master, slave = pty.openpty()

def setup():
    os.setsid()
    fcntl.ioctl(1, termios.TIOCSCTTY, 0)

process = subprocess.Popen([sys.executable, "-c", child, helper], stdin=subprocess.PIPE,
                           stdout=slave, stderr=slave, preexec_fn=setup)
os.close(slave)
# Opposing stdin would produce the wrong result if confirm ever read the pipe.
process.stdin.write(b"n\n" if answer == "y\n" else b"y\n")
process.stdin.close()
output = b""
sent = False
timed_out = False
deadline = time.monotonic() + 6
try:
    while True:
        if time.monotonic() >= deadline:
            timed_out = True
            break
        if select.select([master], [], [], 0.05)[0]:
            try:
                chunk = os.read(master, 65536)
            except OSError as error:
                if error.errno == errno.EIO:
                    break
                raise
            if not chunk:
                break
            output += chunk
            if b"[y/N]" in output and not sent:
                os.write(master, answer.encode())
                sent = True
        elif process.poll() is not None:
            break
finally:
    # PTY EIO can precede waitpid observing a normal Darwin process exit.
    # Give the child a bounded chance to exit before killing its process group.
    try:
        process.wait(timeout=1)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        process.wait(timeout=3)
    os.close(master)
print(json.dumps({"status": process.returncode, "output": output.decode(errors="replace"),
                  "sent": sent, "timedOut": timed_out}))
