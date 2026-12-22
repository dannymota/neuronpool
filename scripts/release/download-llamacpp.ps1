#!/usr/bin/env pwsh
[CmdletBinding()]
param(
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

$Root = Split-Path -Parent (Split-Path -Parent $PSCommandPath)
$BinDir = Join-Path $Root 'packages/host-agent/bin'
$ModelDir = Join-Path $Root 'packages/host-agent/models'
$Bin = Join-Path $BinDir 'llama-server.exe'
$Gguf = Join-Path $ModelDir 'neuronpool-tiny-chat.gguf'
$GgufUrl = if ($env:NEURONPOOL_GGUF_URL) {
  $env:NEURONPOOL_GGUF_URL
} else {
  'https://huggingface.co/ggml-org/models/resolve/main/tinyllamas/stories15M-q4_0.gguf'
}

function Test-Nvidia {
  $smi = Get-Command nvidia-smi -ErrorAction SilentlyContinue
  if (-not $smi) { return $false }
  try {
    & $smi.Source -L *> $null
    return ($LASTEXITCODE -eq 0)
  } catch {
    return $false
  }
}

function Select-LlamaWinAsset {
  param([bool]$Cuda)

  $headers = @{ 'User-Agent' = 'neuronpool-download' }
  if ($env:GITHUB_TOKEN) { $headers['Authorization'] = "Bearer $($env:GITHUB_TOKEN)" }

  $releases = Invoke-RestMethod -Headers $headers -Uri 'https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=30'

  foreach ($rel in $releases) {
    $win = @($rel.assets) | Where-Object {
      $_.name -match '(?i)^llama-.*bin-win' -and
      $_.name -match '(?i)x64\.zip$' -and
      $_.name -notmatch '(?i)arm64'
    }
    if (-not $win) { continue }

    $ordered = @()
    if ($Cuda) {
      $ordered += $win | Where-Object { $_.name -match '(?i)cuda|cublas' }
    }
    $ordered += $win | Where-Object { $_.name -match '(?i)vulkan' }
    $ordered += $win | Where-Object {
      $_.name -match '(?i)cpu' -and $_.name -notmatch '(?i)cuda|cublas|vulkan'
    }

    $choice = $ordered | Select-Object -First 1
    if ($choice) { return $choice }
  }

  return $null
}

$cuda = Test-Nvidia
$flavor = if ($cuda) { 'CUDA (NVIDIA detected)' } else { 'Vulkan (no NVIDIA detected)' }
Write-Host "==> GPU flavor: $flavor"

$asset = Select-LlamaWinAsset -Cuda:$cuda
if (-not $asset) {
  throw "Could not find a llama.cpp win asset in the latest ggml-org/llama.cpp release. Download llama-server.exe manually to $Bin"
}
$backend = 'cpu'
if ($asset.name -match '(?i)cuda|cublas') { $backend = 'cuda' }
elseif ($asset.name -match '(?i)rocm') { $backend = 'rocm' }
elseif ($asset.name -match '(?i)vulkan') { $backend = 'vulkan' }
elseif ($asset.name -match '(?i)sycl') { $backend = 'sycl' }

Write-Host "==> Chosen asset: $($asset.name) ($backend)"
Write-Host "    $($asset.browser_download_url)"

if ($DryRun) {
  Write-Host "DryRun: not downloading. Would install $($asset.name) to $Bin"
  Write-Host "DryRun: would fetch GGUF from $GgufUrl to $Gguf"
  exit 0
}

New-Item -ItemType Directory -Force -Path $BinDir, $ModelDir | Out-Null

if (-not (Test-Path $Bin)) {
  $tmp = (New-Item -ItemType Directory -Path (Join-Path $env:TEMP ("np-llama-" + [Guid]::NewGuid()))).FullName
  try {
    $zip = Join-Path $tmp 'llama.zip'
    Write-Host "==> Downloading $($asset.name)"
    Invoke-WebRequest -Headers @{ 'User-Agent' = 'neuronpool-download' } -Uri $asset.browser_download_url -OutFile $zip
    Expand-Archive -Path $zip -DestinationPath $tmp -Force
    $found = Get-ChildItem -Path $tmp -Recurse -Filter 'llama-server.exe' | Select-Object -First 1
    if (-not $found) { throw "Archive did not contain llama-server.exe" }
    Copy-Item -Path (Join-Path $found.DirectoryName '*') -Destination $BinDir -Recurse -Force
  } finally {
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
  }
}
$tag = if ($asset.name -match 'llama-(b\d+)') { $Matches[1] } else { '' }
@{
  backend = $backend
  asset = $asset.name
  tag = $tag
} | ConvertTo-Json | Set-Content -Path (Join-Path $BinDir 'llama-backend.json') -Encoding utf8
Write-Host "ok: $Bin ($backend)"

if (-not (Test-Path $Gguf) -or ((Get-Item $Gguf).Length -eq 0)) {
  Write-Host "==> Fetching tiny GGUF -> $Gguf"
  Write-Host "    $GgufUrl"
  Invoke-WebRequest -Uri $GgufUrl -OutFile $Gguf
}
Write-Host "ok: $Gguf"

Write-Host ""
Write-Host '$env:NEURONPOOL_RUNNER = "llamacpp"'
Write-Host "`$env:NEURONPOOL_LLAMA_SERVER_BIN = `"$Bin`""
Write-Host "`$env:NEURONPOOL_MODEL_PATH = `"$Gguf`""
Write-Host "Then: neuronpool doctor; neuronpool serve"
Write-Host "llama-server will advertise model neuronpool-tiny-chat (-a)."
