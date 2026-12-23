$ErrorActionPreference = 'Stop'
$root = if ($env:GATE_INSTALL_ROOT) { $env:GATE_INSTALL_ROOT } else { "$env:LOCALAPPDATA\Gate" }
$base = if ($env:GATE_RELEASE_BASE) { $env:GATE_RELEASE_BASE } else { 'https://github.com/Marukohe/Gate/releases/latest/download' }
$arch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString().ToLowerInvariant()
if ($arch -notin 'x64','arm64') { throw "Unsupported CPU $arch" }
$target = "gate-bun-win32-$arch"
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
    try {
        Invoke-WebRequest "$base/$target.tar.gz" -OutFile "$dir\archive"
        if ((Get-FileHash "$dir\archive").Hash -ne $expected) { throw 'Checksum mismatch' }
        tar.exe -xzf "$dir\archive" -C $dir
        if ($LASTEXITCODE) { throw 'Extraction failed' }
        Remove-Item "$dir\archive"
        $installedVer = (& "$dir\runtime.exe" "$dir\bin\gate.js" --version).Trim()
        if ($LASTEXITCODE) { throw 'Could not run Gate' }
        [IO.File]::WriteAllText("$dir\pointer", $name)
        Move-Item -Force "$dir\pointer" "$root\current"
        if ($prevVer) {
            $updated = $true
            Write-Host "Updated Gate v$prevVer -> v$installedVer"
        } else {
            Write-Host "Installed Gate v$installedVer"
        }
        Get-ChildItem "$root\versions" -Directory | Where-Object { $_.Name -ne $name -and $_.Name -ne $prevName } | ForEach-Object {
            Remove-Item -Recurse -Force $_.FullName -ErrorAction SilentlyContinue
        }
    } catch { Remove-Item -Recurse -Force $dir; throw }
}
@'
@echo off
setlocal
set /p gateversion=<"%~dp0current"
"%~dp0versions\%gateversion%\runtime.exe" "%~dp0versions\%gateversion%\bin\gate.js" %*
'@ | Set-Content -Encoding ascii "$root\gate.cmd"
$userPath = [Environment]::GetEnvironmentVariable('Path','User')
if (($userPath -split ';') -notcontains $root) { [Environment]::SetEnvironmentVariable('Path',"$root;$userPath",'User') }
$env:Path = "$root;$env:Path"
if (-not $wasInstalled -or $args.Count -gt 0) {
    & "$root\gate.cmd" @args
} elseif ($updated) {
    Write-Host "Restart Gate if it is already running, or run 'gate' to start."
}
