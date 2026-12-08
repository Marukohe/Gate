"""Build a target-native Gate distribution after npm ci and npm run build.

--targets adds other platforms by swapping in the official Bun runtime for each one, verified against
Bun's published checksums. The app itself is platform-neutral, so a source checkout can deploy account
Gates to Linux and macOS hosts from one machine."""
import argparse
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
import urllib.request
import zipfile

root = Path(__file__).resolve().parents[1]
parser = argparse.ArgumentParser()
parser.add_argument("out")
parser.add_argument("--targets", default="", help="comma-separated extra targets, e.g. linux-arm64,darwin-arm64")
options = parser.parse_args()
out = Path(options.out).resolve()
out.mkdir(parents=True, exist_ok=True)
system = {"Linux": "linux", "Darwin": "darwin", "Windows": "win32"}[platform.system()]
arch = {"x86_64": "x64", "amd64": "x64", "aarch64": "arm64", "arm64": "arm64"}[platform.machine().lower()]
exe = ".exe" if system == "win32" else ""
target = f"gate-bun-{system}-{arch}"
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

    def package(name):
        archive = out / (name + ".tar.gz")
        with tarfile.open(archive, "w:gz", compresslevel=6) as tar:
            for item in sorted(app.iterdir()):
                tar.add(item, arcname=item.name)
        digest = hashlib.sha256(archive.read_bytes()).hexdigest()
        (out / (name + ".json")).write_text(json.dumps({"version": manifest["version"], "sha256": digest}) + "\n")
        (out / (archive.name + ".sha256")).write_text(digest + "  " + archive.name + "\n")
        print(archive)

    package(target)
    bun_assets = {"linux-x64": "bun-linux-x64", "linux-arm64": "bun-linux-aarch64",
                  "darwin-x64": "bun-darwin-x64", "darwin-arm64": "bun-darwin-aarch64"}
    extra = [name for name in options.targets.split(",") if name and "gate-bun-" + name != target]
    if extra:
        native = app / ("runtime" + exe)
        if exe:
            sys.exit("--targets is supported from Linux and macOS builds only")
        version = subprocess.run([native, "--version"], check=True, capture_output=True, text=True).stdout.strip()
        base = f"https://github.com/oven-sh/bun/releases/download/bun-v{version}/"
        with urllib.request.urlopen(base + "SHASUMS256.txt", timeout=60) as response:
            sums = dict(reversed(line.split()) for line in response.read().decode().splitlines() if line.strip())
        saved = Path(tmp, "native-runtime")
        shutil.copy2(native, saved)
        for name in extra:
            asset = bun_assets.get(name)
            if not asset:
                sys.exit(f"Unknown target {name}; choose from {', '.join(bun_assets)}")
            download = Path(tmp, asset + ".zip")
            with urllib.request.urlopen(base + asset + ".zip", timeout=300) as response:
                download.write_bytes(response.read())
            if hashlib.sha256(download.read_bytes()).hexdigest() != sums.get(asset + ".zip"):
                sys.exit(f"Bun {version} {asset}.zip failed checksum verification")
            with zipfile.ZipFile(download) as bundle:
                native.write_bytes(bundle.read(asset + "/bun"))
            native.chmod(0o755)
            (app / "standalone.json").write_text(json.dumps({"asset": "gate-bun-" + name, "version": manifest["version"]}))
            package("gate-bun-" + name)
        shutil.copy2(saved, native)
        (app / "standalone.json").write_text(json.dumps({"asset": target, "version": manifest["version"]}))
    for name in ["install.sh", "install.ps1"]:
        shutil.copy2(root / "packaging" / name, out / name)
