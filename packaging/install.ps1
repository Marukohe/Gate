$ErrorActionPreference = 'Stop'
$root = if ($env:GATE_INSTALL_ROOT) { $env:GATE_INSTALL_ROOT } else { "$env:LOCALAPPDATA\Gate" }
$base = if ($env:GATE_RELEASE_BASE) { $env:GATE_RELEASE_BASE } else { 'https://github.com/Marukohe/Gate/releases/latest/download' }
$arch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString().ToLowerInvariant()
if ($arch -notin 'x64','arm64') { throw "Unsupported CPU $arch" }
$target = "gate-@RUNTIME@-win32-$arch"
New-Item -Force -ItemType Directory "$root\versions" | Out-Null
if (!(Test-Path "$root\current")) {
    $name = [guid]::NewGuid().ToString()
    $dir = "$root\versions\$name"
    New-Item -ItemType Directory $dir | Out-Null
    try {
        Invoke-WebRequest "$base/$target.tar.gz" -OutFile "$dir\archive"
        $expected = ((Invoke-RestMethod "$base/$target.tar.gz.sha256") -split '\s+')[0]
        if ((Get-FileHash "$dir\archive").Hash -ne $expected) { throw 'Checksum mismatch' }
        tar.exe -xzf "$dir\archive" -C $dir
        if ($LASTEXITCODE) { throw 'Extraction failed' }
        Remove-Item "$dir\archive"
        & "$dir\runtime.exe" "$dir\bin\gate.js" --version
        if ($LASTEXITCODE) { throw 'Could not run Gate' }
        [IO.File]::WriteAllText("$dir\pointer",$name)
        [IO.File]::Move("$dir\pointer","$root\current")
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
& "$root\gate.cmd" @args
