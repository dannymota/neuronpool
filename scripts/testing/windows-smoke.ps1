#!/usr/bin/env pwsh
[CmdletBinding()]
param(
  [switch]$DryRun,
  [switch]$RealLlama,
  [string]$ApiUrl = $(if ($env:NEURONPOOL_API_URL) { $env:NEURONPOOL_API_URL } else { 'https://neuronpool.org' }),
  [string]$Model = $(if ($env:NEURONPOOL_MODELS) { ($env:NEURONPOOL_MODELS -split ',')[0].Trim() } else { 'neuronpool-tiny-chat' }),
  [int]$TimeoutSec = 120
)

$ErrorActionPreference = 'Stop'

function Test-NeuronpoolWindows {
  if ($PSVersionTable.PSEdition -eq 'Desktop') { return $true }
  return [bool]$IsWindows
}

function Get-SecretEnv {
  param([string[]]$Names)
  foreach ($name in $Names) {
    $value = [Environment]::GetEnvironmentVariable($name)
    if ($value) { return $value.Trim() }
  }
  return $null
}

function Resolve-NeuronpoolCli {
  param([string]$Root)
  $cliTs = Join-Path $Root 'packages/host-agent/src/cli.ts'
  if (Test-Path -LiteralPath $cliTs) {
    $npx = Get-Command npx -ErrorAction SilentlyContinue
    if (-not $npx) { throw 'npx not on PATH — install Node 22+ or run from a repo checkout with npx' }
    return @{ Kind = 'tsx'; File = $npx.Source; Prefix = @('--yes', 'tsx', $cliTs) }
  }
  $bin = Get-Command neuronpool -ErrorAction SilentlyContinue
  if ($bin) { return @{ Kind = 'bin'; File = $bin.Source; Prefix = @() } }
  throw 'neuronpool CLI not found — run from a repo checkout or install the Windows host agent'
}

function Invoke-Neuronpool {
  param($Cli, [string[]]$CliArgs, [hashtable]$EnvExtra)
  $prev = @{}
  if ($EnvExtra) {
    foreach ($key in $EnvExtra.Keys) {
      $prev[$key] = [Environment]::GetEnvironmentVariable($key)
      [Environment]::SetEnvironmentVariable($key, [string]$EnvExtra[$key])
    }
  }
  try {
    & $Cli.File @($Cli.Prefix + $CliArgs)
    if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) {
      $command = if (@($CliArgs).Count -gt 0) { [string]$CliArgs[0] } else { '<unknown>' }
      throw "neuronpool $command exited $LASTEXITCODE"
    }
  } finally {
    if ($EnvExtra) {
      foreach ($key in $EnvExtra.Keys) {
        [Environment]::SetEnvironmentVariable($key, $prev[$key])
      }
    }
  }
}

function Quote-ProcessArg {
  param([string]$Value)
  if ($Value -notmatch '[\s"]') { return $Value }
  return '"' + ($Value -replace '\\', '\\' -replace '"', '\"') + '"'
}

function Get-RegisteredHostId {
  param([string]$LogPath)
  if (-not (Test-Path -LiteralPath $LogPath)) { return $null }
  $text = Get-Content -LiteralPath $LogPath -Raw -ErrorAction SilentlyContinue
  if (-not $text) { return $null }
  $m = [regex]::Match($text, 'Sharing .+\(([0-9a-fA-F-]{36})\)')
  if ($m.Success) { return $m.Groups[1].Value }
  return $null
}

function Get-GpuLabel {
  $smi = Get-Command nvidia-smi -ErrorAction SilentlyContinue
  if (-not $smi) { return 'none' }
  try {
    $name = & $smi.Source --query-gpu=name --format=csv,noheader 2>$null | Select-Object -First 1
    if ($name) { return $name.Trim() }
  } catch {
    return 'nvidia'
  }
  return 'nvidia'
}

if (-not (Test-NeuronpoolWindows)) {
  [Console]::Error.WriteLine('scripts/testing/windows-smoke.ps1 is Windows-only. Run it on a Windows box/VM (pwsh). Do not spoof os=windows from Linux.')
  exit 2
}

$Root = Split-Path -Parent (Split-Path -Parent $PSCommandPath)
$hostToken = Get-SecretEnv @('HOST_TOKEN', 'NEURONPOOL_HOST_TOKEN')
$apiKey = Get-SecretEnv @('API_KEY', 'NEURONPOOL_API_KEY')
$runnerLabel = if ($RealLlama) { 'llamacpp' } else { 'mock' }
$gpuLabel = Get-GpuLabel

Write-Host "==> T06.5 Windows smoke"
Write-Host "    api    $ApiUrl"
Write-Host "    model  $Model"
Write-Host "    runner $runnerLabel"
Write-Host "    gpu    $gpuLabel"

if ($DryRun) {
  Write-Host 'DryRun: would login --token, doctor, serve, GET /v1/hosts (os=windows), POST /v1/chat/completions (X-NeuronPool-Route: self)'
  Write-Host 'DryRun: prints the host id and Inference-Id'
  exit 0
}

if (-not $hostToken) {
  [Console]::Error.WriteLine('HOST_TOKEN or NEURONPOOL_HOST_TOKEN is required (ht-neuronpool-…)')
  exit 1
}
if (-not $apiKey) {
  [Console]::Error.WriteLine('API_KEY or NEURONPOOL_API_KEY is required (sk-neuronpool-…, same account as the host token)')
  exit 1
}

$cli = Resolve-NeuronpoolCli -Root $Root
$env:NEURONPOOL_API_URL = $ApiUrl
$env:NEURONPOOL_HOST_TOKEN = $hostToken
$env:NEURONPOOL_MODELS = $Model
if (-not $RealLlama) {
  $env:NEURONPOOL_MOCK_INFERENCE = '1'
} else {
  Remove-Item Env:NEURONPOOL_MOCK_INFERENCE -ErrorAction SilentlyContinue
}

$serveProc = $null
$work = Join-Path ([System.IO.Path]::GetTempPath()) ("np-win-smoke-" + [Guid]::NewGuid().ToString('n'))
New-Item -ItemType Directory -Force -Path $work | Out-Null
$serveOut = Join-Path $work 'serve.log'
$serveErr = Join-Path $work 'serve.err'

try {
  Write-Host '==> login'
  Invoke-Neuronpool -Cli $cli -CliArgs @('login', '--token', $hostToken)

  Write-Host '==> doctor'
  Invoke-Neuronpool -Cli $cli -CliArgs @('doctor')

  Write-Host '==> serve (background)'
  $serveArgs = @($cli.Prefix | ForEach-Object { Quote-ProcessArg $_ }) + @('serve')
  $serveProc = Start-Process -FilePath $cli.File -ArgumentList $serveArgs -WorkingDirectory $Root -PassThru -NoNewWindow -RedirectStandardOutput $serveOut -RedirectStandardError $serveErr

  $hostId = $null
  $row = $null
  $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSec)
  $authHost = @{ Authorization = "Bearer $hostToken"; Accept = 'application/json' }
  while ([DateTime]::UtcNow -lt $deadline) {
    if ($serveProc.HasExited) {
      $tail = ''
      if (Test-Path $serveErr) { $tail = Get-Content -LiteralPath $serveErr -Raw }
      throw "serve exited $($serveProc.ExitCode) before register. $tail"
    }
    $fromLog = Get-RegisteredHostId -LogPath $serveOut
    if (-not $fromLog) { $fromLog = Get-RegisteredHostId -LogPath $serveErr }
    if ($fromLog) { $hostId = $fromLog }
    if (-not $hostId) {
      Start-Sleep -Seconds 2
      continue
    }
    $remain = [Math]::Max(1, [int]($deadline - [DateTime]::UtcNow).TotalSeconds)
    try {
      $listed = Invoke-RestMethod -Uri "$ApiUrl/v1/hosts" -Headers $authHost -Method GET -TimeoutSec $remain
      $win = @($listed.hosts) | Where-Object { $_.id -eq $hostId } | Select-Object -First 1
      if ($win -and $win.os -eq 'windows' -and $win.online) {
        $row = $win
        break
      }
    } catch {
    }
    Start-Sleep -Seconds 2
  }
  if (-not $hostId) { throw "serve did not log 'Sharing <model> from <name> (<id>)' within ${TimeoutSec}s" }
  if (-not $row) { throw "GET /v1/hosts host $hostId did not become online os=windows within ${TimeoutSec}s" }

  Write-Host "==> host $hostId os=windows"

  Write-Host '==> buyer POST /v1/chat/completions (X-NeuronPool-Route: self)'
  $body = @{
    model = $Model
    messages = @(@{ role = 'user'; content = 'ping' })
    max_tokens = 16
    stream = $false
  } | ConvertTo-Json -Compress
  $chatHeaders = @{
    Authorization = "Bearer $apiKey"
    'Content-Type' = 'application/json'
    'X-NeuronPool-Route' = 'self'
  }
  $chat = Invoke-WebRequest -Uri "$ApiUrl/v1/chat/completions" -Headers $chatHeaders -Method POST -Body $body -TimeoutSec $TimeoutSec
  if ($chat.StatusCode -ne 200) {
    throw "chat completions HTTP $($chat.StatusCode): $($chat.Content)"
  }
  $jobId = $chat.Headers['Inference-Id']
  if ($jobId -is [array]) { $jobId = $jobId[0] }
  if (-not $jobId) { throw 'chat completed but Inference-Id header was missing' }
  $payload = $chat.Content | ConvertFrom-Json
  $text = $payload.choices[0].message.content
  if (-not $text) { throw 'chat completed with empty content' }

  $date = Get-Date -Format 'yyyy-MM-dd'
  Write-Host "==> PASS host=$hostId job=$jobId"
  Write-Host "| $date | $hostId | $jobId | $runnerLabel | $gpuLabel |"
  exit 0
} finally {
  if ($serveProc -and -not $serveProc.HasExited) {
    try { Stop-Process -Id $serveProc.Id -Force -ErrorAction SilentlyContinue } catch { }
  }
  Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
}
