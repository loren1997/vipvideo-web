param([Parameter(Mandatory=$true)][string]$WixBin)
$ErrorActionPreference = 'Stop'
$WixBin = (Resolve-Path -LiteralPath $WixBin).Path
$output = Join-Path $PSScriptRoot 'build'
New-Item $output -ItemType Directory -Force | Out-Null
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe'
function Invoke-VipTool([string]$Tool, [string[]]$Arguments) {
    & $Tool @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Tool failed with code $LASTEXITCODE" }
}
Push-Location $output
try {
    Add-Type -AssemblyName System.Drawing
    $image = [System.Drawing.Bitmap]::new(64,64)
    $graphics = [System.Drawing.Graphics]::FromImage($image)
    $graphics.SmoothingMode = 'AntiAlias'
    $graphics.Clear([System.Drawing.ColorTranslator]::FromHtml('#10151f'))
    $mint = [System.Drawing.SolidBrush]::new([System.Drawing.ColorTranslator]::FromHtml('#62dcc8'))
    $graphics.FillPolygon($mint, [System.Drawing.Point[]]@('21,13','51,32','21,51'))
    $graphics.Dispose()
    $mint.Dispose()
    $stream = [System.IO.File]::Create((Join-Path $output 'VipVideo.ico'))
    try { [System.Drawing.Icon]::FromHandle($image.GetHicon()).Save($stream) }
    finally { $stream.Dispose(); $image.Dispose() }
    $flags = @('/nologo','/codepage:65001','/optimize+','/warnaserror+','/r:System.Drawing.dll','/r:System.Windows.Forms.dll')
    Invoke-VipTool $csc ($flags + @('/target:exe','/out:Check.exe','/main:VipVideo.Check','..\Client.cs','..\Check.cs'))
    Invoke-VipTool '.\Check.exe' @()
    Invoke-VipTool $csc ($flags + @('/target:winexe','/out:VipVideo.exe','/win32icon:VipVideo.ico','/win32manifest:..\app.manifest','..\Client.cs'))
    $version = [System.Version]::Parse((Get-Item .\VipVideo.exe).VersionInfo.FileVersion).ToString(3)
    Copy-Item ..\..\LICENSE .\LICENSE.txt -Force
    $rtf = [regex]::Replace((Get-Content .\LICENSE.txt -Raw -Encoding UTF8), '[^\x00-\x7F]', {param($c) '\u'+[int][char]$c.Value+'?'})
    [IO.File]::WriteAllText((Join-Path $output 'License.rtf'), '{\rtf1\ansi\fs19 '+($rtf.Replace("`n",'\par '))+'}', [Text.Encoding]::ASCII)
    Invoke-VipTool "$WixBin\candle.exe" @('-nologo',"-dVersion=$version",'..\VipVideo.wxs')
    Invoke-VipTool "$WixBin\light.exe" @('-nologo','-ext','WixUIExtension','-cultures:zh-cn','-out','VipVideo-Windows.msi','VipVideo.wixobj')
    $digest = (Get-FileHash .\VipVideo-Windows.msi -Algorithm SHA256).Hash.ToLowerInvariant()
    Set-Content -Encoding ASCII .\VipVideo-Windows.msi.sha256 "$digest  VipVideo-Windows.msi"
    Write-Output "VipVideo-Windows.msi $version $digest"
} finally { Pop-Location }
