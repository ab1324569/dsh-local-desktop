# Build desktop-helper.exe with the .NET Framework 4.x C# compiler shipped with Windows.
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$root = Split-Path -Parent $here
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $csc)) { throw "csc.exe not found at $csc" }
$fw = Split-Path -Parent $csc
$bin = Join-Path $root 'bin'
New-Item -ItemType Directory -Force -Path $bin | Out-Null
$out = Join-Path $bin 'desktop-helper.exe'
$src = Join-Path $here 'DesktopHelper.cs'
& $csc /nologo /target:exe /codepage:65001 /optimize+ /out:$out `
  /r:"$fw\System.Windows.Forms.dll" /r:"$fw\System.Drawing.dll" /r:"$fw\System.Web.Extensions.dll" $src
if ($LASTEXITCODE -ne 0) { throw "csc failed with exit code $LASTEXITCODE" }
Write-Output ("BUILT " + $out + " " + (Get-Item $out).Length + " bytes")
