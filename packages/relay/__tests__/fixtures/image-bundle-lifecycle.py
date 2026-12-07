"""Exercise real process-group cleanup and CLI signal handling without Docker."""
import contextlib
import importlib.util
import io
import json
from pathlib import Path
import subprocess
import sys
import time

sys.dont_write_bytecode = True
helper, root, encoded = sys.argv[1:]
options = json.loads(encoded)
spec = importlib.util.spec_from_file_location("image_bundle_fixture", Path(__file__).with_name("image-bundle-fixture.py"))
fixture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixture)
module = fixture.load_module(helper)
result = {}
if options.get("cli_signal"):
    runner = fixture.ImageFixture(module, {"signal_download": options["cli_signal"]})
    module.Runner = lambda: runner
    output = io.StringIO()
    with contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
        status = module.main(["--base-url", "https://mirror.example.com/releases/v1", "--manifest-sha256", runner.sha])
    result = {"status": status, "remaining": [p for p in runner.download_roots if Path(p).exists()], "output": output.getvalue()}
else:
    marker = Path(root) / "orphan-marker"
    child = f"import time; from pathlib import Path; time.sleep(0.7); Path({str(marker)!r}).write_text('orphan')"
    parent = f"import subprocess, sys, time; subprocess.Popen([sys.executable, '-c', {child!r}]); "
    parent += "time.sleep(30)" if options["runner"] == "active" else "sys.exit(0)"
    timed_out = False
    try:
        module.Runner().run([sys.executable, "-c", parent], timeout=0.15)
    except subprocess.TimeoutExpired:
        timed_out = True
    time.sleep(0.9)
    result = {"timedOut": timed_out, "marker": marker.exists()}
print(json.dumps(result))
