<#
.SYNOPSIS
Collects a point-in-time Docker resource baseline for CPMIS containers.

.DESCRIPTION
Windows-compatible PowerShell collector for Docker Desktop / Linux containers.
Collects container CPU, memory, network/block I/O, PIDs, lifecycle state,
restart/OOM status, and optional docker system disk-usage snapshots to CSV.

The script is read-only: it does NOT run docker prune/compose down/volume removal.
It does NOT export container environment variables or secrets.

.EXAMPLE
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/collect-docker-baseline.ps1 -IntervalSeconds 15 -DurationMinutes 30

.EXAMPLE
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/collect-docker-baseline.ps1 -Once -Services cpmis-api,cpmis-mongo

.EXAMPLE
# Start a bounded run, then create the stop file to finish gracefully.
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/collect-docker-baseline.ps1 -IntervalSeconds 5 -DurationMinutes 30 -StopFile .\artifacts\resource-baseline\stop.collector
#>
[CmdletBinding()]
param(
  [ValidateRange(2, 3600)]
  [int]$IntervalSeconds = 15,

  [ValidateRange(1, 10080)]
  [int]$DurationMinutes = 60,

  [string]$OutputPath = "",

  [string[]]$Services = @(),

  [switch]$Once,

  [switch]$SkipDockerSystemDf,

  # Optional graceful early stop: create this file while collecting to stop
  # after the current sample and still write metadata.
  [string]$StopFile = ""
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Write-Info([string]$Message) {
  Write-Host "[baseline] $Message"
}

function Fail([string]$Message) {
  throw "[baseline] $Message"
}

function Get-UtcNowIso {
  return (Get-Date).ToUniversalTime().ToString("o")
}

function Ensure-ParentDir([string]$Path) {
  $parent = Split-Path -Parent $Path
  if ($parent -and -not (Test-Path -LiteralPath $parent)) {
    New-Item -ItemType Directory -Path $parent -Force | Out-Null
  }
}

function Invoke-Docker {
  param([string[]]$DockerArgs)
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    $output = & docker @DockerArgs 2>&1
    $exit = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $prevEap
  }
  $text = ($output | ForEach-Object { if ($_ -is [System.Management.Automation.ErrorRecord]) { $_.Exception.Message } else { $_.ToString() } }) -join [Environment]::NewLine
  if ($exit -ne 0) {
    $msg = $text.Trim()
    if (-not $msg) { $msg = "docker command failed with exit code $exit" }
    throw $msg
  }
  return $text
}

function Test-DockerAvailable {
  if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
    Fail "Docker CLI not found in PATH. Install/start Docker Desktop and ensure 'docker' is available."
  }
  try {
    Invoke-Docker @("info", "--format", "{{.ServerVersion}}") | Out-Null
  } catch {
    Fail "Docker is not available or not running. Details: $($_.Exception.Message)"
  }
}

function Normalize-Name([string]$Name) {
  if (-not $Name) { return "" }
  return $Name.Trim().TrimStart("/")
}

function Normalize-ServiceFilter([string[]]$Names) {
  $items = @()
  foreach ($entry in $Names) {
    if ($null -eq $entry) { continue }
    # powershell -File passes comma-separated values as a single string;
    # interactive invocation may pass a real array. Support both.
    foreach ($part in ($entry -split ",")) {
      $trimmed = $part.Trim()
      if ($trimmed) { $items += $trimmed }
    }
  }
  return @($items | Select-Object -Unique)
}

function Parse-JsonLines([string]$Text) {
  $items = @()
  foreach ($line in ($Text -split "`r?`n")) {
    $trim = $line.Trim()
    if (-not $trim) { continue }
    try {
      $items += ($trim | ConvertFrom-Json)
    } catch {
      # Skip malformed line but keep collection going.
      Write-Warning "[baseline] Skipping malformed JSON line: $trim"
    }
  }
  return $items
}

function Get-ContainerInspectRows([string[]]$ServiceFilter) {
  $psOut = Invoke-Docker @("ps", "-a", "--format", "{{.ID}}")
  $ids = @()
  foreach ($line in ($psOut -split "`r?`n")) {
    $t = $line.Trim()
    if ($t) { $ids += $t }
  }
  if ($ids.Count -eq 0) { return @() }

  $inspectArgs = @("inspect") + @($ids)
  $inspectOut = Invoke-Docker $inspectArgs
  $inspect = $inspectOut | ConvertFrom-Json
  $rows = @()
  foreach ($c in $inspect) {
    $name = Normalize-Name ([string]$c.Name)
    $labels = $c.Config.Labels
    $composeService = ""
    $composeProject = ""
    if ($null -ne $labels) {
      foreach ($p in $labels.PSObject.Properties) {
        if ($p.Name -eq "com.docker.compose.service") { $composeService = [string]$p.Value }
        if ($p.Name -eq "com.docker.compose.project") { $composeProject = [string]$p.Value }
      }
    }
    $state = $c.State
    $row = [ordered]@{
      container_id      = [string]$c.Id
      container_name    = $name
      compose_service   = $composeService
      compose_project   = $composeProject
      image             = [string]$c.Config.Image
      status            = [string]$state.Status
      running           = [bool]$state.Running
      restarting        = [bool]$state.Restarting
      oom_killed        = [bool]$state.OOMKilled
      restart_count     = [int]$c.RestartCount
      started_at        = [string]$state.StartedAt
      finished_at       = [string]$state.FinishedAt
      health_status     = ""
    }
    if ($state.PSObject.Properties.Name -contains "Health" -and $null -ne $state.Health -and $state.Health.PSObject.Properties.Name -contains "Status") {
      $row.health_status = [string]$state.Health.Status
    }
    $rows += [pscustomobject]$row
  }

  if ($ServiceFilter -and $ServiceFilter.Count -gt 0) {
    $set = @{}
    foreach ($s in $ServiceFilter) {
      if ($s -and $s.Trim()) { $set[$s.Trim().ToLowerInvariant()] = $true }
    }
    $rows = $rows | Where-Object {
      $nameKey = ([string]$_.container_name).ToLowerInvariant()
      $svcKey = ([string]$_.compose_service).ToLowerInvariant()
      $set.ContainsKey($nameKey) -or ($svcKey -and $set.ContainsKey($svcKey))
    }
  }

  return $rows
}

function Get-StatsRows([string[]]$ServiceFilter) {
  # docker stats --no-stream only reports running containers.
  $statsOut = Invoke-Docker @("stats", "--no-stream", "--format", "{{json .}}")
  $items = Parse-JsonLines $statsOut
  $rows = @()
  foreach ($s in $items) {
    if ($s.PSObject.Properties.Name -notcontains "Name") { continue }
    $name = Normalize-Name ([string]$s.Name)
    $rows += [pscustomobject]([ordered]@{
      container_name = $name
      cpu_percent    = [string]$s.CPUPerc
      mem_usage      = [string]$s.MemUsage
      mem_percent    = [string]$s.MemPerc
      net_io         = [string]$s.NetIO
      block_io       = [string]$s.BlockIO
      pids           = [string]$s.PIDs
    })
  }
  if ($ServiceFilter -and $ServiceFilter.Count -gt 0) {
    $set = @{}
    foreach ($s in $ServiceFilter) { if ($s -and $s.Trim()) { $set[$s.Trim().ToLowerInvariant()] = $true } }
    $rows = $rows | Where-Object { $set.ContainsKey(([string]$_.container_name).ToLowerInvariant()) }
  }
  return $rows
}

function Get-DockerSystemDfRows([string]$Timestamp, [int]$SampleIndex) {
  $rows = @()
  try {
    $out = Invoke-Docker @("system", "df", "--format", "{{json .}}")
    foreach ($item in (Parse-JsonLines $out)) {
      $rows += [pscustomobject]([ordered]@{
        timestamp    = $Timestamp
        sample_index = $SampleIndex
        resource_type = [string]$item.Type
        total        = [string]$item.TotalCount
        active       = [string]$item.Active
        size         = [string]$item.Size
        reclaimable  = [string]$item.Reclaimable
      })
    }
  } catch {
    # Fallback for environments where --format json is unsupported.
    Write-Warning "[baseline] docker system df --format json failed ($($_.Exception.Message)); falling back to plain text snapshot."
    $plain = Invoke-Docker @("system", "df")
    $rows += [pscustomobject]([ordered]@{
      timestamp     = $Timestamp
      sample_index  = $SampleIndex
      resource_type = "text_snapshot"
      total         = ""
      active        = ""
      size          = ""
      reclaimable   = (($plain -split "`r?`n") -join " | ")
    })
  }
  return $rows
}

Test-DockerAvailable

if (-not $OutputPath) {
  $stamp = (Get-Date).ToUniversalTime().ToString("yyyyMMddTHHmmssZ")
  $OutputPath = Join-Path (Get-Location) "artifacts/resource-baseline/$stamp-docker-baseline.csv"
}
Ensure-ParentDir $OutputPath

$dfOutputPath = [System.IO.Path]::ChangeExtension($OutputPath, $null).TrimEnd('.') + ".system-df.csv"
$metaOutputPath = [System.IO.Path]::ChangeExtension($OutputPath, $null).TrimEnd('.') + ".meta.json"

$Services = @(Normalize-ServiceFilter $Services)

$deadline = (Get-Date).AddMinutes($DurationMinutes)
$sampleIndex = 0
$containerRows = @()
$dfRows = @()
$stopRequested = $false

Write-Info "Docker available. Output: $OutputPath"
Write-Info "IntervalSeconds=$IntervalSeconds DurationMinutes=$DurationMinutes Once=$([bool]$Once)"
if ($StopFile) { Write-Info "StopFile=$StopFile" }

do {
  if ($StopFile -and (Test-Path -LiteralPath $StopFile)) {
    $stopRequested = $true
    Write-Info "Stop file found; ending after collected samples."
    break
  }
  $sampleIndex++
  $timestamp = Get-UtcNowIso
  try {
    $inspectRows = @(Get-ContainerInspectRows -ServiceFilter $Services)
    $statsRows = @(Get-StatsRows -ServiceFilter $Services)
    $statsByName = @{}
    foreach ($s in $statsRows) { $statsByName[([string]$s.container_name).ToLowerInvariant()] = $s }

    foreach ($c in $inspectRows) {
      $key = ([string]$c.container_name).ToLowerInvariant()
      $stats = $null
      if ($statsByName.ContainsKey($key)) { $stats = $statsByName[$key] }
      $containerRows += [pscustomobject]([ordered]@{
        timestamp       = $timestamp
        sample_index    = $sampleIndex
        container_name  = $c.container_name
        compose_service = $c.compose_service
        compose_project = $c.compose_project
        image           = $c.image
        status          = $c.status
        running         = $c.running
        restarting      = $c.restarting
        oom_killed      = $c.oom_killed
        restart_count   = $c.restart_count
        health_status   = $c.health_status
        started_at      = $c.started_at
        finished_at     = $c.finished_at
        cpu_percent     = if ($stats) { $stats.cpu_percent } else { "" }
        mem_usage       = if ($stats) { $stats.mem_usage } else { "" }
        mem_percent     = if ($stats) { $stats.mem_percent } else { "" }
        net_io          = if ($stats) { $stats.net_io } else { "" }
        block_io        = if ($stats) { $stats.block_io } else { "" }
        pids            = if ($stats) { $stats.pids } else { "" }
      })
    }

    if (-not $SkipDockerSystemDf) {
      $dfRows += Get-DockerSystemDfRows -Timestamp $timestamp -SampleIndex $sampleIndex
    }

    # Flush after each sample so partial data survives interruption.
    $containerRows | Export-Csv -LiteralPath $OutputPath -NoTypeInformation -Encoding UTF8
    if (-not $SkipDockerSystemDf) {
      $dfRows | Export-Csv -LiteralPath $dfOutputPath -NoTypeInformation -Encoding UTF8
    }

    Write-Info "Sample $sampleIndex collected: containers=$($inspectRows.Count) running_stats=$($statsRows.Count)"
  } catch {
    Write-Warning "[baseline] Sample $sampleIndex failed: $($_.Exception.Message)"
  }

  if ($StopFile -and (Test-Path -LiteralPath $StopFile)) {
    $stopRequested = $true
    Write-Info "Stop file found; ending after sample $sampleIndex."
    break
  }
  if ($Once) { break }
  if ((Get-Date) -ge $deadline) { break }
  Start-Sleep -Seconds $IntervalSeconds
} while ($true)

try { $dockerServer = (Invoke-Docker @("version", "--format", "{{.Server.Version}}")).Trim() } catch { $dockerServer = "unavailable" }

$meta = [ordered]@{
  collected_at_utc   = Get-UtcNowIso
  interval_seconds   = $IntervalSeconds
  duration_minutes   = $DurationMinutes
  once               = [bool]$Once
  services_filter    = @($Services)
  skip_docker_system_df = [bool]$SkipDockerSystemDf
  stop_file          = if ($StopFile) { [System.IO.Path]::GetFileName($StopFile) } else { "" }
  stop_requested     = [bool]$stopRequested
  samples_collected  = $sampleIndex
  output_csv         = [System.IO.Path]::GetFileName($OutputPath)
  system_df_csv      = if ($SkipDockerSystemDf) { "" } else { [System.IO.Path]::GetFileName($dfOutputPath) }
  docker_server      = $dockerServer
  notes              = "Read-only baseline collection. No secrets exported. No destructive Docker commands. Machine-specific raw artifacts are local; commit only sanitized CPMIS summaries."
}
$meta | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $metaOutputPath -Encoding UTF8

Write-Info "Done. CSV: $OutputPath"
if (-not $SkipDockerSystemDf) { Write-Info "Docker system df CSV: $dfOutputPath" }
Write-Info "Metadata: $metaOutputPath"
