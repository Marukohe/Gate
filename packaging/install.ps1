$ErrorActionPreference = 'Stop'

# User-facing messages (kept together for easy wording updates).
$msgNextStart = "Next: run 'gate' to start Gate and get your sign-in link."
$msgNextRestart = "Next: run 'gate stop; gate' to restart, or 'gate' to start."

$root = if ($env:GATE_INSTALL_ROOT) { $env:GATE_INSTALL_ROOT } else { "$env:LOCALAPPDATA\Gate" }
$base = if ($env:GATE_RELEASE_BASE) { $env:GATE_RELEASE_BASE } else { 'https://github.com/Marukohe/Gate/releases/latest/download' }
$arch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString().ToLowerInvariant()
if ($arch -notin 'x64','arm64') { throw "Unsupported CPU $arch" }
$target = "gate-bun-win32-$arch"

$isTty = $false
try { $isTty = (-not [Console]::IsOutputRedirected) -and (-not [Console]::IsErrorRedirected) } catch {}

New-Item -Force -ItemType Directory "$root\versions" | Out-Null
$wasInstalled = Test-Path "$root\current"
$updated = $false
$prevName = $null
$prevVer = $null
if ($wasInstalled) {
    $prevName = (Get-Content "$root\current" -ErrorAction SilentlyContinue | Select-Object -First 1)
    if ($prevName) {
        $prevDir = "$root\versions\$prevName"
        if (Test-Path "$prevDir\runtime.exe") {
            try { $prevVer = (& "$prevDir\runtime.exe" "$prevDir\bin\gate.js" --version 2>$null).Trim() } catch {}
        }
    }
}

$prevProgress = $ProgressPreference
$ProgressPreference = 'SilentlyContinue'
$targetVer = $null
$expected = $null
try {
    $meta = Invoke-RestMethod "$base/$target.json"
    if ($meta.version) { $targetVer = [string]$meta.version }
    if ($meta.sha256) { $expected = [string]$meta.sha256 }
} catch {}

if ($prevVer -and $targetVer -and ($prevVer -eq $targetVer)) {
    Write-Host "Gate v$prevVer is already installed."
} else {
    if (-not $expected) {
        $expected = ((Invoke-RestMethod "$base/$target.tar.gz.sha256") -split '\s+')[0]
    }
    $name = [guid]::NewGuid().ToString()
    $dir = "$root\versions\$name"
    New-Item -ItemType Directory $dir | Out-Null
    $committed = $false
    try {
        if ($isTty) {
            if ($targetVer) { Write-Host "Downloading Gate v$targetVer..." } else { Write-Host "Downloading Gate..." }
            if (Get-Command curl.exe -ErrorAction SilentlyContinue) {
                & curl.exe -fL --progress-bar "$base/$target.tar.gz" -o "$dir\archive"
                if ($LASTEXITCODE) { throw "Download failed (exit $LASTEXITCODE)" }
            } else {
                $ProgressPreference = 'Continue'
                Invoke-WebRequest "$base/$target.tar.gz" -OutFile "$dir\archive"
                $ProgressPreference = 'SilentlyContinue'
            }
        } else {
            Invoke-WebRequest "$base/$target.tar.gz" -OutFile "$dir\archive"
        }
        if ((Get-FileHash "$dir\archive").Hash -ne $expected) { throw 'Checksum mismatch' }
        tar.exe -xzf "$dir\archive" -C $dir
        if ($LASTEXITCODE) { throw 'Extraction failed' }
        Remove-Item "$dir\archive"
        $installedVer = (& "$dir\runtime.exe" "$dir\bin\gate.js" --version).Trim()
        if ($LASTEXITCODE) { throw 'Could not run Gate' }
        [IO.File]::WriteAllText("$dir\pointer", $name)
        Move-Item -Force "$dir\pointer" "$root\current"
        $committed = $true
        if ($prevVer) {
            $updated = $true
            Write-Host "Updated Gate v$prevVer -> v$installedVer."
        } else {
            Write-Host "Installed Gate v$installedVer."
        }
        Get-ChildItem "$root\versions" -Directory | Where-Object { $_.Name -ne $name -and $_.Name -ne $prevName } | ForEach-Object {
            Remove-Item -Recurse -Force $_.FullName -ErrorAction SilentlyContinue
        }
    } finally {
        $ProgressPreference = $prevProgress
        if (-not $committed -and (Test-Path $dir)) {
            Remove-Item -Recurse -Force $dir -ErrorAction SilentlyContinue
        }
    }
}
$ProgressPreference = $prevProgress

@'
@echo off
setlocal
set /p gateversion=<"%~dp0current"
"%~dp0versions\%gateversion%\runtime.exe" "%~dp0versions\%gateversion%\bin\gate.js" %*
'@ | Set-Content -Encoding ascii "$root\gate.cmd"

$userPath = [Environment]::GetEnvironmentVariable('Path','User')
if (($userPath -split ';') -notcontains $root) { [Environment]::SetEnvironmentVariable('Path',"$root;$userPath",'User') }
if (($env:Path -split ';') -notcontains $root) { $env:Path = "$root;$env:Path" }

if ($updated) {
    Write-Host $msgNextRestart
} else {
    Write-Host $msgNextStart
}
Write-Host "If 'gate' is not found in this shell, run:"
Write-Host "  & `"$root\gate.cmd`""
