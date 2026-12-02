"""Build a target-native Gate distribution after npm ci and npm run build."""
import hashlib
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys
import tarfile
import tempfile

root = Path(__file__).resolve().parents[1]
out = Path(sys.argv[1]).resolve()
out.mkdir(parents=True, exist_ok=True)
kind = (root / "packaging/runtime").read_text().strip()
system = {"Linux": "linux", "Darwin": "darwin", "Windows": "win32"}[platform.system()]
arch = {"x86_64": "x64", "amd64": "x64", "aarch64": "arm64", "arm64": "arm64"}[platform.machine().lower()]
exe = ".exe" if system == "win32" else ""
target = f"gate-{kind}-{system}-{arch}"
npm = shutil.which("npm")
manifest = json.loads((root / "package.json").read_text())
with tempfile.TemporaryDirectory() as tmp:
    deps = Path(tmp, "deps")
    app = Path(tmp, "app")
    deps.mkdir()
    app.mkdir()
    for name in ["package.json", "package-lock.json", "server/package.json", "client/package.json"]:
        dest = deps / name
        dest.parent.mkdir(exist_ok=True)
        shutil.copy2(root / name, dest)
    subprocess.run([npm, "ci", "--workspace=server", "--include-workspace-root", "--omit=dev",
                    "--ignore-scripts", "--no-audit", "--no-fund"], cwd=deps, check=True)
    modules = deps / "node_modules"
    for link in modules.iterdir():
        if link.is_symlink():
            link.unlink()
    shutil.rmtree(modules / ".bin", ignore_errors=True)
    sqlite = modules / "better-sqlite3"
    shutil.rmtree(sqlite)
    shutil.copy2(shutil.which(os.environ.get("BUN", "bun")), app / ("runtime" + exe))
    shutil.move(modules, app / "node_modules")
    for name in ["bin", "server/dist", "client/dist"]:
        shutil.copytree(root / name, app / name, ignore=shutil.ignore_patterns("*.d.ts", "*.js.map"))
    shutil.copy2(root / "package.json", app)
    (app / "standalone.json").write_text(json.dumps({"asset": target, "version": manifest["version"]}))
    subprocess.run([app / ("runtime" + exe), app / "bin/gate.js", "--version"], check=True)
    archive = out / (target + ".tar.gz")
    with tarfile.open(archive, "w:gz", compresslevel=6) as tar:
        for item in sorted(app.iterdir()):
            tar.add(item, arcname=item.name)
    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    (out / (target + ".json")).write_text(json.dumps({"version": manifest["version"], "sha256": digest}) + "\n")
    (out / (archive.name + ".sha256")).write_text(digest + "  " + archive.name + "\n")
    for name in ["install.sh", "install.ps1"]:
        script = (root / "packaging" / name).read_text().replace("@RUNTIME@", kind)
        (out / name).write_bytes(script.encode("utf-8"))
    print(archive)
