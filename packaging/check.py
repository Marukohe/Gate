"""Smoke-test the archive with an isolated install root and the packaged runtime."""
import http.client
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tarfile
import tempfile
import time

archive = Path(sys.argv[1]).resolve()
with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    install = root / ".local" / "share" / "gate"
    app = install / "versions" / "fixture"
    app.mkdir(parents=True)
    with tarfile.open(archive) as tar:
        tar.extractall(app, filter="data")
    (install / "current").write_text(app.name)
    runtime = app / ("runtime.exe" if os.name == "nt" else "runtime")
    env = dict(os.environ, GATE_DATA_DIR=str(root / "data"), GATE_TOKEN="package-check")
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    args = [runtime, app / "bin/gate.js", "-h", "127.0.0.1", "-p", str(port)]
    process = subprocess.Popen(args + ["--foreground"], env=env, stdin=subprocess.DEVNULL)
    try:
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            if process.poll() is not None:
                raise RuntimeError("Gate exited before listening")
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=2)
            try:
                conn.request("GET", "/api/update", headers={"Authorization": "Bearer package-check"})
                response = conn.getresponse()
                status = json.loads(response.read())
                if status and status["phase"] == "idle":
                    break
            except OSError:
                pass
            finally:
                conn.close()
            time.sleep(0.05)
        else:
            raise RuntimeError("Gate worker did not become ready")
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=2)
        try:
            conn.request("GET", "/spa-fallback-check")
            response = conn.getresponse()
            body = response.read().decode("utf-8", errors="ignore")
            assert response.status == 200 and "<html" in body.lower(), f"Expected SPA fallback HTML, got {response.status}"
        finally:
            conn.close()
        assert "already running" in subprocess.check_output(args, env=env, text=True, timeout=5)
    finally:
        if os.name == "nt" and process.poll() is None:
            subprocess.run(["taskkill", "/PID", str(process.pid), "/T", "/F"], check=True)
        else:
            process.terminate()
        process.wait(timeout=10)
