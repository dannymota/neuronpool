[CmdletBinding()]
param(
  [switch]$DryRun,
  [string]$Version = $env:NEURONPOOL_VERSION,
  [Alias('Token')]
  [string]$Org,
  [string]$Api = $(if ($env:NEURONPOOL_API_URL) { $env:NEURONPOOL_API_URL } else { 'https://neuronpool.org' }),
  [string]$Pool,
  [switch]$SkipService,
  [string]$VerifyDir,
  [string]$Repo = $(if ($env:NEURONPOOL_REPO) { $env:NEURONPOOL_REPO } else { 'dannymota/neuronpool' })
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$script:CosignIdentityRegexp = '^https://github\.com/dannymota/neuronpool/\.github/workflows/release\.yml@refs/tags/.*$'
$script:CosignOidcIssuer = 'https://token.actions.githubusercontent.com'
$script:ReleasePubkey = if ($env:NEURONPOOL_RELEASE_PUBKEY) { $env:NEURONPOOL_RELEASE_PUBKEY } else { '' }

function Get-NeuronpoolPlatform {
  param([string]$Arch = $(if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }))
  if (-not $Arch) { $Arch = 'AMD64' }
  switch ($Arch.ToUpperInvariant()) {
    'AMD64' { return 'windows-x64' }
    'X64' { return 'windows-x64' }
    'X86' { throw 'NeuronPool needs 64-bit Windows.' }
    'ARM64' { throw 'NeuronPool runs on Windows PCs with an Intel or AMD processor. This one has an ARM processor.' }
    default { throw "unsupported architecture: $Arch" }
  }
}

function Get-NeuronpoolAssetName {
  param([string]$Platform = (Get-NeuronpoolPlatform))
  switch ($Platform) {
    'windows-x64' { return 'neuronpool-windows-x64.exe' }
    'linux-x64' { return 'neuronpool-linux-x64' }
    'linux-arm64' { return 'neuronpool-linux-arm64' }
    'darwin-arm64' { return 'neuronpool-darwin-arm64' }
    default { throw "unknown platform: $Platform" }
  }
}

function Get-NeuronpoolReleaseUrl {
  param(
    [Parameter(Mandatory = $true)][string]$Asset,
    [string]$Tag = $Version,
    [string]$Repository = $Repo
  )
  $v = if ($Tag) { $Tag.TrimStart('v') } else { '' }
  if ($v) {
    return "https://github.com/$Repository/releases/download/v$v/$Asset"
  }
  return "https://github.com/$Repository/releases/latest/download/$Asset"
}

function Get-FileSha256Hex {
  param([Parameter(Mandatory = $true)][string]$Path)
  return (Get-FileHash -Algorithm SHA256 -Path $Path).Hash.ToLowerInvariant()
}

function Get-ManifestSha256ForPlatform {
  param(
    [Parameter(Mandatory = $true)][string]$ManifestPath,
    [Parameter(Mandatory = $true)][string]$Platform
  )
  $data = Get-Content -Raw -Path $ManifestPath | ConvertFrom-Json
  foreach ($b in @($data.builds)) {
    if ($b.platform -eq $Platform) {
      return ([string]$b.sha256).Trim().ToLowerInvariant()
    }
  }
  throw "manifest has no sha256 for platform $Platform"
}

function Assert-NeuronpoolSha256 {
  param(
    [Parameter(Mandatory = $true)][string]$Binary,
    [Parameter(Mandatory = $true)][string]$Manifest,
    [Parameter(Mandatory = $true)][string]$Platform
  )
  $got = Get-FileSha256Hex -Path $Binary
  $want = Get-ManifestSha256ForPlatform -ManifestPath $Manifest -Platform $Platform
  if ($got -ne $want) {
    throw "sha256 mismatch for $Platform`: got $got want $want (refusing tampered binary)"
  }
  Write-Host "ok: sha256 $got"
}

function Invoke-NeuronpoolCosignVerify {
  param(
    [Parameter(Mandatory = $true)][string]$Binary,
    [Parameter(Mandatory = $true)][string]$Sig,
    [Parameter(Mandatory = $true)][string]$Pem
  )
  $cosign = Get-Command cosign -ErrorAction SilentlyContinue
  if (-not $cosign) { return $false }
  & $cosign.Source verify-blob `
    --certificate $Pem `
    --signature $Sig `
    --certificate-identity-regexp $script:CosignIdentityRegexp `
    --certificate-oidc-issuer $script:CosignOidcIssuer `
    $Binary
  if ($LASTEXITCODE -ne 0) {
    throw 'The download could not be verified, so it was not installed.'
  }
  Write-Host 'ok: cosign keyless identity'
  return $true
}

function Find-NeuronpoolOpenssl {
  $found = Get-Command openssl -ErrorAction SilentlyContinue
  if ($found) { return $found.Source }
  foreach ($root in @($env:ProgramFiles, ${env:ProgramFiles(x86)})) {
    if (-not $root) { continue }
    $bundled = Join-Path $root 'Git\usr\bin\openssl.exe'
    if (Test-Path $bundled) { return $bundled }
  }
  return $null
}

function Assert-NeuronpoolManifestSignature {
  param(
    [Parameter(Mandatory = $true)][string]$Manifest,
    [Parameter(Mandatory = $true)][string]$Signature
  )
  if (-not $script:ReleasePubkey) { return }
  if (-not (Test-Path $Signature)) { throw 'This release has no signature, so it was not installed.' }
  $openssl = Find-NeuronpoolOpenssl
  if (-not $openssl) { throw 'The release signature cannot be checked, so nothing was installed. Install Git for Windows, then run this again.' }
  $keys = Join-Path ([System.IO.Path]::GetTempPath()) ("np-key-" + [Guid]::NewGuid().ToString('n'))
  New-Item -ItemType Directory -Force -Path $keys | Out-Null
  try {
    $pem = Join-Path $keys 'key.pem'
    $raw = Join-Path $keys 'sig'
    [System.IO.File]::WriteAllText($pem, "-----BEGIN PUBLIC KEY-----`nMCowBQYDK2VwAyEA$($script:ReleasePubkey.Trim())`n-----END PUBLIC KEY-----`n")
    try {
      [System.IO.File]::WriteAllBytes($raw, [Convert]::FromBase64String(((Get-Content -Raw -Path $Signature) -replace '\s', '')))
    } catch {
      throw 'The release signature is damaged, so nothing was installed.'
    }
    $ErrorActionPreference = 'Continue'
    & $openssl pkeyutl -verify -pubin -inkey $pem -rawin -in $Manifest -sigfile $raw 2>&1 | Out-Null
    $checked = $LASTEXITCODE
    $ErrorActionPreference = 'Stop'
    if ($checked -ne 0) { throw 'The release signature is wrong, so nothing was installed.' }
    Write-Host 'ok: manifest signature (offline release key)'
  } finally {
    Remove-Item -Recurse -Force $keys -ErrorAction SilentlyContinue
  }
}

function Test-NeuronpoolSignedIn {
  param([Parameter(Mandatory = $true)][string]$Api)
  $folder = if ($env:NEURONPOOL_CONFIG_DIR) { $env:NEURONPOOL_CONFIG_DIR } else { Join-Path $env:LOCALAPPDATA 'NeuronPool' }
  $settings = Join-Path $folder 'config.json'
  if (-not (Test-Path $settings)) { return $false }
  $text = Get-Content -Raw -Path $settings
  return $text.Contains('"hostToken"') -and $text.Contains('"' + $Api + '"')
}

function Test-NeuronpoolWatched {
  if ($env:NP_WATCHED) { return $true }
  return [Environment]::UserInteractive -and -not [Console]::IsOutputRedirected
}

function Write-NeuronpoolSteps {
  param([string]$Api, [string]$Pool)
  Write-Host ''
  Write-Host "Sign in: neuronpool login --api $Api"
  if ($Pool) { Write-Host "Join the pool: neuronpool pool join --code $Pool" }
  Write-Host 'Start sharing: neuronpool serve'
}

function Start-NeuronpoolWithComputer {
  param([string]$Program, [string]$Api, [switch]$SkipService)
  if ($SkipService) { return }
  $env:NEURONPOOL_API_URL = $Api
  & $Program install-service | Out-Null
  if ($LASTEXITCODE -ne 0) { Write-Host 'It will not start by itself when this computer restarts. Start it with: neuronpool serve' }
}

function Invoke-NeuronpoolStep {
  param(
    [Parameter(Mandatory = $true)][string]$Program,
    [Parameter(Mandatory = $true)][string[]]$Arguments,
    [Parameter(Mandatory = $true)][string]$Failed
  )
  & $Program @Arguments
  if ($LASTEXITCODE -ne 0) { throw $Failed }
}

function Assert-NeuronpoolRelease {
  param(
    [Parameter(Mandatory = $true)][string]$Work,
    [Parameter(Mandatory = $true)][string]$Platform,
    [Parameter(Mandatory = $true)][string]$Asset
  )
  $binary = Join-Path $Work $Asset
  $manifest = Join-Path $Work 'manifest.json'
  $sig = Join-Path $Work "$Asset.sig"
  $pem = Join-Path $Work "$Asset.pem"
  if (-not (Test-Path $binary)) { throw "missing binary $binary" }
  if (-not (Test-Path $manifest)) { throw 'missing manifest.json' }
  Assert-NeuronpoolManifestSignature -Manifest $manifest -Signature (Join-Path $Work 'manifest.sig')
  Assert-NeuronpoolSha256 -Binary $binary -Manifest $manifest -Platform $Platform
  if ((Test-Path $sig) -and (Test-Path $pem) -and (Get-Command cosign -ErrorAction SilentlyContinue)) {
    [void](Invoke-NeuronpoolCosignVerify -Binary $binary -Sig $sig -Pem $pem)
  }
}

function Add-NeuronpoolUserPath {
  param([Parameter(Mandatory = $true)][string]$BinDir)
  if ($DryRun) {
    Write-Host "DryRun: would add $BinDir to user PATH"
    return
  }
  $userPath = (Get-Item 'HKCU:\Environment').GetValue('Path', '', 'DoNotExpandEnvironmentNames')
  if (-not $userPath) { $userPath = '' }
  $parts = @($userPath -split ';' | Where-Object { $_ -and $_.Trim() } | ForEach-Object { [Environment]::ExpandEnvironmentVariables($_.Trim()).TrimEnd('\') })
  if ($parts -contains $BinDir) {
    Write-Host "ok: PATH already contains $BinDir"
    return
  }
  $next = if ($userPath.Trim()) { "$userPath;$BinDir" } else { $BinDir }
  Set-ItemProperty -Path 'HKCU:\Environment' -Name 'Path' -Value $next -Type ExpandString
  [Environment]::SetEnvironmentVariable('NEURONPOOL_PATH_CHANGED', $null, 'User')
  $env:Path = "$BinDir;$env:Path"
  Write-Host "ok: added $BinDir to user PATH"
}

function Install-Neuronpool {
  $platform = Get-NeuronpoolPlatform
  $asset = Get-NeuronpoolAssetName -Platform $platform
  $binDir = Join-Path $env:LOCALAPPDATA 'NeuronPool\bin'
  $dest = Join-Path $binDir 'neuronpool.exe'

  $binaryUrl = Get-NeuronpoolReleaseUrl -Asset $asset
  $sigUrl = Get-NeuronpoolReleaseUrl -Asset "$asset.sig"
  $pemUrl = Get-NeuronpoolReleaseUrl -Asset "$asset.pem"
  $manifestUrl = Get-NeuronpoolReleaseUrl -Asset 'manifest.json'
  $manifestSigUrl = Get-NeuronpoolReleaseUrl -Asset 'manifest.sig'

  if ($DryRun -and -not $VerifyDir) {
    Write-Host "DryRun: platform=$platform asset=$asset"
    Write-Host "DryRun: would download $binaryUrl"
    Write-Host "DryRun: would download $sigUrl"
    Write-Host "DryRun: would download $pemUrl"
    Write-Host "DryRun: would download $manifestUrl"
    Write-Host "DryRun: would download $manifestSigUrl"
    Write-Host "DryRun: would install to $dest"
    Add-NeuronpoolUserPath -BinDir $binDir
    if ($Org) { Write-Host "DryRun: would run neuronpool login --token <redacted> --api $Api" }
    if ($Pool -and $Org) { Write-Host "DryRun: would run neuronpool pool join --code $Pool" }
    if (-not $SkipService) { Write-Host 'DryRun: would run neuronpool install-service' }
    if (-not $Org) { Write-NeuronpoolSteps -Api $Api -Pool $Pool }
    return
  }

  if ($VerifyDir) {
    Assert-NeuronpoolRelease -Work $VerifyDir -Platform $platform -Asset $asset
    return
  }

  $work = Join-Path ([System.IO.Path]::GetTempPath()) ("np-install-" + [Guid]::NewGuid().ToString('n'))
  New-Item -ItemType Directory -Force -Path $work | Out-Null
  try {
    $headers = @{ 'User-Agent' = 'neuronpool-install' }
    Write-Host "==> platform $platform  asset $asset"
    try {
      Invoke-WebRequest -Headers $headers -Uri $binaryUrl -OutFile (Join-Path $work $asset)
    } catch {
      $status = 0
      if ($_.Exception.PSObject.Properties['Response'] -and $_.Exception.Response) { $status = [int]$_.Exception.Response.StatusCode }
      if ($status -ne 404) { throw "The download failed. Check your internet connection, then run the installer again. ($($_.Exception.Message))" }
      Write-Host ''
      Write-Host "error: no NeuronPool release is published yet at https://github.com/$Repo/releases"
      if ($Version) { Write-Host "       (requested version: $Version)" }
      Write-Host 'Install from source instead (needs Node 22+ and git):'
      Write-Host "  git clone https://github.com/$Repo.git; cd neuronpool; npm ci"
      Write-Host "  `$env:NEURONPOOL_API_URL = '$Api'"
      Write-Host '  npx tsx packages/host-agent/src/cli.ts login        # or: login --token ht-neuronpool-...'
      Write-Host '  npx tsx packages/host-agent/src/cli.ts doctor; npx tsx packages/host-agent/src/cli.ts serve'
      throw
    }
    try {
      Invoke-WebRequest -Headers $headers -Uri $manifestUrl -OutFile (Join-Path $work 'manifest.json')
    } catch {
      throw 'This release is incomplete, so it was not installed. Try again later.'
    }
    if (Get-Command cosign -ErrorAction SilentlyContinue) {
      try {
        Invoke-WebRequest -Headers $headers -Uri $sigUrl -OutFile (Join-Path $work "$asset.sig")
        Invoke-WebRequest -Headers $headers -Uri $pemUrl -OutFile (Join-Path $work "$asset.pem")
      } catch {
        throw 'This release has no cosign signature, so it was not installed.'
      }
    }
    try {
      Invoke-WebRequest -Headers $headers -Uri $manifestSigUrl -OutFile (Join-Path $work 'manifest.sig')
    } catch {
      Write-Host 'note: manifest.sig not found (continuing)'
    }

    Assert-NeuronpoolRelease -Work $work -Platform $platform -Asset $asset

    New-Item -ItemType Directory -Force -Path $binDir | Out-Null
    Copy-Item -Force -Path (Join-Path $work $asset) -Destination "$dest.new"
    if (Test-Path $dest) {
      Remove-Item -Force -ErrorAction SilentlyContinue -Path "$dest.old"
      Move-Item -Force -Path $dest -Destination "$dest.old"
    }
    Move-Item -Force -Path "$dest.new" -Destination $dest
    Remove-Item -Force -ErrorAction SilentlyContinue -Path "$dest.old"
    Write-Host "ok: installed $dest"
    Add-NeuronpoolUserPath -BinDir $binDir

    if ($Org) {
      Invoke-NeuronpoolStep -Program $dest -Arguments @('login', '--token', $Org, '--api', $Api) -Failed 'NeuronPool is installed, but signing in failed. Sign in with: neuronpool login'
      if ($Pool) {
        Invoke-NeuronpoolStep -Program $dest -Arguments @('pool', 'join', '--code', $Pool) -Failed "NeuronPool is installed, but joining the pool failed. Join with: neuronpool pool join --code $Pool"
      }
      Start-NeuronpoolWithComputer -Program $dest -Api $Api -SkipService:$SkipService
      return
    }
    $signedIn = Test-NeuronpoolSignedIn -Api $Api
    if (-not (Test-NeuronpoolWatched)) {
      if ($signedIn) { Start-NeuronpoolWithComputer -Program $dest -Api $Api -SkipService:$SkipService } else { Write-NeuronpoolSteps -Api $Api -Pool $Pool }
      return
    }
    Write-Host ''
    if (-not $signedIn) {
      $env:NEURONPOOL_INSTALLER = '1'
      & $dest login --api $Api
      if ($LASTEXITCODE -ne 0) {
        Write-Host 'NeuronPool is installed, but this computer is not signed in.'
        Write-NeuronpoolSteps -Api $Api -Pool $Pool
        return
      }
    }
    if ($Pool) {
      & $dest pool join --code $Pool
      if ($LASTEXITCODE -ne 0) { Write-Host "Join later with: neuronpool pool join --code $Pool" }
    }
    Start-NeuronpoolWithComputer -Program $dest -Api $Api -SkipService:$SkipService
    Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
    & $dest serve
  } finally {
    Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
  }
}

if ($env:NEURONPOOL_INSTALL_DOTSOURCE -ne '1' -and $MyInvocation.InvocationName -ne '.') {
  Install-Neuronpool
}
