<#
.SYNOPSIS
Executes scripts/collect-docker-baseline.ps1 against an available Docker CLI.

.DESCRIPTION
Read-only collector execution harness. It exercises:
- docker inspect parsing for one running and one stopped container
- docker stats parsing and -Services filtering
- multi-sample CSV generation and graceful interruption via -StopFile
- docker system df --format json failure fallback (via temporary PATH shim)
- metadata generation and secret-free output artifacts

Runs on Windows PowerShell 5.1 and PowerShell 7 (Windows or Linux). It creates
only temporary local files under the system temp directory. It does not run
docker prune/compose down/volume rm and does not start/stop/remove containers.
#>
[CmdletBinding()]
param(
  [string]$OutputRoot = ""
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
$isWindowsHost = ($env:OS -eq "Windows_NT")
$currentPowerShell = [System.Diagnostics.Process]::GetCurrentProcess().MainModule.FileName

function Write-Step([string]$Message) { Write-Host "[validate] $Message" }
function Assert-Condition([bool]$Condition, [string]$Message) {
  if (-not $Condition) { throw "FAIL: $Message" }
  Write-Host "  PASS: $Message"
}

function Assert-CleanCompletion([string]$StdoutPath, [string]$StderrPath, [string]$Label) {
  $outRaw = if (Test-Path -LiteralPath $StdoutPath) { Get-Content -LiteralPath $StdoutPath -Raw } else { "" }
  $errRaw = if (Test-Path -LiteralPath $StderrPath) { Get-Content -LiteralPath $StderrPath -Raw } else { "" }
  $outText = [string]$outRaw
  $errText = [string]$errRaw
  $donePattern = "\[baseline\] Done\."
  $fatalPattern = "(?i)(operationstopped|uncaught exception|unhandled exception|execution_harness_fail|fatal error)"
  $hasDone = [System.Text.RegularExpressions.Regex]::IsMatch($outText, $donePattern)
  $hasFatal = [System.Text.RegularExpressions.Regex]::IsMatch($errText, $fatalPattern, [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)
  Assert-Condition $hasDone "$Label wrote its completion log"
  Assert-Condition (-not $hasFatal) "$Label wrote no fatal stderr errors"
}

function Start-CollectorProcess {
  param(
    [string[]]$CollectorArgs,
    [string]$StdoutPath,
    [string]$StderrPath
  )
  $launchArgs = @("-NoProfile")
  if ($isWindowsHost) { $launchArgs += @("-ExecutionPolicy", "Bypass") }
  $launchArgs += $CollectorArgs

  $startParams = @{
    FilePath               = $currentPowerShell
    ArgumentList           = $launchArgs
    PassThru               = $true
    RedirectStandardOutput = $StdoutPath
    RedirectStandardError  = $StderrPath
  }
  if ($isWindowsHost) { $startParams.WindowStyle = "Hidden" } else { $startParams.NoNewWindow = $true }
  return Start-Process @startParams
}

function Invoke-DockerText {
  param([string[]]$DockerArgs)
  $prev = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    $output = & docker @DockerArgs 2>&1
    $exit = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $prev
  }
  $text = ($output | ForEach-Object {
    if ($_ -is [System.Management.Automation.ErrorRecord]) { $_.Exception.Message } else { $_.ToString() }
  }) -join [Environment]::NewLine
  if ($exit -ne 0) { throw "docker $($DockerArgs -join ' ') failed: $($text.Trim())" }
  return $text
}

function Get-Names([string[]]$DockerArgs) {
  $text = Invoke-DockerText $DockerArgs
  $names = @()
  foreach ($line in ($text -split "`r?`n")) {
    $trim = $line.Trim().TrimStart("/")
    if ($trim) { $names += $trim }
  }
  return @($names)
}

function Get-FirstCandidate([string[]]$Candidates) {
  foreach ($name in $Candidates) {
    $rcText = (Invoke-DockerText @("inspect", $name, "--format", "{{.RestartCount}}")).Trim()
    $rc = 0
    if ([int]::TryParse($rcText, [ref]$rc) -and $rc -eq 0) { return $name }
  }
  return ""
}

function Wait-ForSampleCount([string]$CsvPath, [int]$Minimum, [int]$TimeoutSeconds) {
  $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
  $count = 0
  while ((Get-Date) -lt $deadline) {
    Start-Sleep -Seconds 2
    if (Test-Path -LiteralPath $CsvPath) {
      try {
        $rows = @(Import-Csv -LiteralPath $CsvPath)
        $count = @($rows | Select-Object -ExpandProperty sample_index -Unique).Count
      } catch { }
    }
    if ($count -ge $Minimum) { break }
  }
  return $count
}

function Get-SidecarPath([string]$CsvPath, [string]$Suffix) {
  return [System.IO.Path]::ChangeExtension($CsvPath, $null).TrimEnd(".") + $Suffix
}

try {
  Write-Step "Checking Docker availability"
  $server = (Invoke-DockerText @("info", "--format", "{{.ServerVersion}}")).Trim()
  if (-not $server) { throw "Docker server version was empty" }
  Write-Host "  Docker server: $server"

  if (-not $OutputRoot) {
    $tempRoot = Join-Path ([System.IO.Path]::GetTempPath()) "opencode"
    $OutputRoot = Join-Path $tempRoot ("cpmis-baseline-execution-" + (Get-Date -Format "yyyyMMddHHmmss"))
  }
  New-Item -ItemType Directory -Force -Path $OutputRoot | Out-Null
  $collector = Join-Path $PSScriptRoot "collect-docker-baseline.ps1"
  if (-not (Test-Path -LiteralPath $collector)) { throw "Collector not found: $collector" }

  Write-Step "Discovering one running and one stopped container"
  $runningCandidates = @(Get-Names @("ps", "--filter", "status=running", "--format", "{{.Names}}"))
  $preferredRunning = @($runningCandidates | Where-Object { $_ -like "cpmis-*" })
  if ($preferredRunning.Count -gt 0) { $runningCandidates = @($preferredRunning) + @($runningCandidates) }
  $running = Get-FirstCandidate $runningCandidates
  if (-not $running) { throw "No running container with RestartCount=0 was available for validation" }

  $stoppedCandidates = @(Get-Names @("ps", "-a", "--filter", "status=exited", "--format", "{{.Names}}"))
  $preferredStopped = @($stoppedCandidates | Where-Object { $_ -like "cpmis-*" })
  if ($preferredStopped.Count -gt 0) { $stoppedCandidates = @($preferredStopped) + @($stoppedCandidates) }
  $stopped = ""
  foreach ($name in $stoppedCandidates) { $stopped = $name; break }
  if (-not $stopped) { throw "No exited container was available for validation" }
  Write-Host "  Running: $running"
  Write-Host "  Stopped: $stopped"

  # ---------------------------------------------------------------- Test 1/2
  Write-Step "Test 1/2: inspect parsing, stats parsing, and -Services filtering"
  $out1 = Join-Path $OutputRoot "inspect-filter.csv"
  $stdout1 = Join-Path $OutputRoot "inspect-filter.stdout.log"
  $stderr1 = Join-Path $OutputRoot "inspect-filter.stderr.log"
  $p1 = Start-CollectorProcess -CollectorArgs @(
    "-File", $collector,
    "-Once", "-SkipDockerSystemDf", "-OutputPath", $out1,
    "-Services", "$running,$stopped"
  ) -StdoutPath $stdout1 -StderrPath $stderr1
  $p1.WaitForExit(180000) | Out-Null
  Assert-Condition $p1.HasExited "collector -Once process exited"
  Assert-CleanCompletion $stdout1 $stderr1 "collector -Once"

  $rows1 = @(Import-Csv -LiteralPath $out1)
  Assert-Condition ($rows1.Count -eq 2) "filtered CSV contained exactly two container rows"
  $names1 = @($rows1 | Select-Object -ExpandProperty container_name)
  Assert-Condition ($names1 -contains $running) "running container present in CSV"
  Assert-Condition ($names1 -contains $stopped) "stopped container present in CSV"

  $inspectText = Invoke-DockerText @("inspect", $running, $stopped, "--format", "{{.Name}}|{{.State.Status}}|{{.State.Running}}|{{.RestartCount}}|{{.State.OOMKilled}}")
  $inspectMap = @{}
  foreach ($line in ($inspectText -split "`r?`n")) {
    $parts = $line.Split("|")
    if ($parts.Count -lt 5) { continue }
    $inspectName = $parts[0].Trim().TrimStart("/")
    $inspectMap[$inspectName] = @{
      status        = $parts[1].Trim()
      running       = ($parts[2].Trim().ToLowerInvariant() -eq "true")
      restart_count = [int]$parts[3]
      oom_killed    = ($parts[4].Trim().ToLowerInvariant() -eq "true")
    }
  }

  $rowRunning = @($rows1 | Where-Object { $_.container_name -eq $running })[0]
  $rowStopped = @($rows1 | Where-Object { $_.container_name -eq $stopped })[0]
  $expRunning = $inspectMap[$running]
  $expStopped = $inspectMap[$stopped]
  Assert-Condition ([string]$rowRunning.status -eq $expRunning.status) "running state matches docker inspect"
  Assert-Condition ([bool]::Parse($rowRunning.running) -eq $expRunning.running) "running flag matches docker inspect"
  Assert-Condition ([int]$rowRunning.restart_count -eq $expRunning.restart_count) "restart count matches docker inspect"
  Assert-Condition ([bool]::Parse($rowRunning.oom_killed) -eq $expRunning.oom_killed) "OOMKilled matches docker inspect"
  Assert-Condition ([string]$rowStopped.status -eq $expStopped.status) "stopped state matches docker inspect"
  Assert-Condition ([bool]::Parse($rowStopped.running) -eq $expStopped.running) "stopped running flag matches docker inspect"
  Assert-Condition (-not [string]::IsNullOrWhiteSpace($rowRunning.cpu_percent)) "running CPU% was parsed"
  Assert-Condition (-not [string]::IsNullOrWhiteSpace($rowRunning.mem_usage)) "running memory usage was parsed"
  Assert-Condition (-not [string]::IsNullOrWhiteSpace($rowRunning.mem_percent)) "running memory % was parsed"
  Assert-Condition (-not [string]::IsNullOrWhiteSpace($rowRunning.net_io)) "running network I/O was parsed"
  Assert-Condition (-not [string]::IsNullOrWhiteSpace($rowRunning.block_io)) "running block I/O was parsed"
  Assert-Condition (-not [string]::IsNullOrWhiteSpace($rowRunning.pids)) "running PID count was parsed"
  Assert-Condition ([string]::IsNullOrWhiteSpace($rowStopped.cpu_percent)) "stopped CPU% is empty (no live stats)"
  Assert-Condition ([string]::IsNullOrWhiteSpace($rowStopped.mem_usage)) "stopped memory usage is empty"
  Assert-Condition ([string]::IsNullOrWhiteSpace($rowStopped.pids)) "stopped PID count is empty"

  $statsText = Invoke-DockerText @("stats", "--no-stream", "--format", "{{json .}}")
  $statsNames = @()
  foreach ($line in ($statsText -split "`r?`n")) {
    $trim = $line.Trim()
    if (-not $trim) { continue }
    try {
      $item = $trim | ConvertFrom-Json
      if ($item.PSObject.Properties.Name -contains "Name") { $statsNames += ([string]$item.Name).TrimStart("/") }
    } catch { }
  }
  Assert-Condition ($statsNames -contains $running) "direct docker stats contains the running container"
  Assert-Condition ($statsNames -notcontains $stopped) "direct docker stats excludes the stopped container"

  # ------------------------------------------------------------- Test 3/5
  Write-Step "Test 3/5: multiple samples, system df rows, metadata, graceful interruption"
  $out3 = Join-Path $OutputRoot "multisample.csv"
  $stdout3 = Join-Path $OutputRoot "multisample.stdout.log"
  $stderr3 = Join-Path $OutputRoot "multisample.stderr.log"
  $stopFile = Join-Path $OutputRoot "stop.collector"
  $p3 = Start-CollectorProcess -CollectorArgs @(
    "-File", $collector,
    "-IntervalSeconds", "2", "-DurationMinutes", "10", "-OutputPath", $out3,
    "-Services", "$running,$stopped", "-StopFile", $stopFile
  ) -StdoutPath $stdout3 -StderrPath $stderr3
  $samplesBeforeStop = Wait-ForSampleCount $out3 3 120
  Assert-Condition ($samplesBeforeStop -ge 3) "at least three samples were written before interruption"
  New-Item -ItemType File -Path $stopFile -Force | Out-Null
  $p3.WaitForExit(120000) | Out-Null
  Assert-Condition $p3.HasExited "gracefully interrupted collector exited"
  Assert-CleanCompletion $stdout3 $stderr3 "gracefully interrupted collector"

  $rows3 = @(Import-Csv -LiteralPath $out3)
  $indices3 = @($rows3 | Select-Object -ExpandProperty sample_index -Unique)
  $timestamps3 = @($rows3 | Select-Object -ExpandProperty timestamp -Unique)
  Assert-Condition ($indices3.Count -ge 3) "CSV contained multiple sample_index values"
  Assert-Condition ($timestamps3.Count -eq $indices3.Count) "each sample had a distinct UTC timestamp"
  Assert-Condition (@($rows3 | Where-Object { $_.container_name -eq $running }).Count -ge 3) "running container repeated across samples"
  Assert-Condition (@($rows3 | Where-Object { $_.container_name -eq $stopped }).Count -ge 3) "stopped container repeated across samples"

  $dfOut3 = Get-SidecarPath $out3 ".system-df.csv"
  $dfRows3 = @(Import-Csv -LiteralPath $dfOut3)
  $dfIndices3 = @($dfRows3 | Select-Object -ExpandProperty sample_index -Unique)
  $dfTypes3 = @($dfRows3 | Select-Object -ExpandProperty resource_type -Unique)
  Assert-Condition ($dfIndices3.Count -eq $indices3.Count) "system-df CSV contained one snapshot per sample"
  foreach ($type in @("Images", "Containers", "Local Volumes", "Build Cache")) {
    Assert-Condition ($dfTypes3 -contains $type) "system-df CSV contained $type"
  }

  $metaPath3 = Get-SidecarPath $out3 ".meta.json"
  Assert-Condition (Test-Path -LiteralPath $metaPath3) "metadata JSON was written after interruption"
  $meta3 = Get-Content -LiteralPath $metaPath3 -Raw | ConvertFrom-Json
  Assert-Condition ([bool]$meta3.stop_requested) "metadata records stop_requested=true"
  Assert-Condition ([int]$meta3.samples_collected -eq $indices3.Count) "metadata samples_collected matches CSV"
  Assert-Condition ([string]$meta3.docker_server -match "^[0-9]") "metadata docker_server was populated"
  Assert-Condition (@($meta3.services_filter) -contains $running) "metadata normalized -Services comma string"
  Assert-Condition (@($meta3.services_filter) -contains $stopped) "metadata contains both filtered containers"

  # ------------------------------------------------------------------ Test 4
  Write-Step "Test 4: docker system df --format json fallback"
  $shimDir = Join-Path $OutputRoot "docker-shim"
  New-Item -ItemType Directory -Force -Path $shimDir | Out-Null
  $realDocker = (Get-Command docker).Source
  if (-not $realDocker) { throw "Could not resolve the real docker CLI for fallback shim" }
  if ($isWindowsHost) {
    $shimPath = Join-Path $shimDir "docker.bat"
    $shimContent = @"
@echo off
setlocal
set "REAL_DOCKER=$realDocker"
if /I "%~1"=="system" (
  if /I "%~2"=="df" (
    if /I "%~3"=="--format" (
      echo simulated failure: docker system df --format json is unsupported >&2
      exit /b 1
    )
  )
)
"%REAL_DOCKER%" %*
exit /b %ERRORLEVEL%
"@
  } else {
    $shimPath = Join-Path $shimDir "docker"
    $shimContent = @"
#!/bin/sh
REAL_DOCKER="$realDocker"
if [ "`$1" = "system" ] && [ "`$2" = "df" ] && [ "`$3" = "--format" ]; then
  echo "simulated failure: docker system df --format json is unsupported" >&2
  exit 1
fi
exec "`$REAL_DOCKER" "`$@"
"@
  }
  Set-Content -LiteralPath $shimPath -Value $shimContent -Encoding ASCII
  if (-not $isWindowsHost) {
    & chmod +x $shimPath
    if ($LASTEXITCODE -ne 0) { throw "chmod +x failed for $shimPath" }
  }

  $out4 = Join-Path $OutputRoot "fallback.csv"
  $stdout4 = Join-Path $OutputRoot "fallback.stdout.log"
  $stderr4 = Join-Path $OutputRoot "fallback.stderr.log"
  $originalPath = $env:PATH
  try {
    $env:PATH = $shimDir + [System.IO.Path]::PathSeparator + $originalPath
    Assert-Condition ((Get-Command docker).Source -eq $shimPath) "temporary docker shim resolved first in PATH"
    $p4 = Start-CollectorProcess -CollectorArgs @(
      "-File", $collector,
      "-Once", "-OutputPath", $out4, "-Services", "$running,$stopped"
    ) -StdoutPath $stdout4 -StderrPath $stderr4
    $p4.WaitForExit(180000) | Out-Null
  } finally {
    $env:PATH = $originalPath
  }
  Assert-Condition $p4.HasExited "fallback collector exited"
  Assert-CleanCompletion $stdout4 $stderr4 "fallback collector"
  $stdout4Text = (Get-Content -LiteralPath $stdout4 -Raw)
  Assert-Condition ($stdout4Text -match "falling back to plain text snapshot") "fallback warning was emitted"
  $dfOut4 = Get-SidecarPath $out4 ".system-df.csv"
  $dfRows4 = @(Import-Csv -LiteralPath $dfOut4)
  Assert-Condition ($dfRows4.Count -eq 1) "fallback wrote exactly one text_snapshot row"
  Assert-Condition ($dfRows4[0].resource_type -eq "text_snapshot") "fallback resource_type is text_snapshot"
  Assert-Condition ($dfRows4[0].reclaimable -match "TYPE") "fallback retained plain docker system df text"
  $metaPath4 = Get-SidecarPath $out4 ".meta.json"
  $meta4 = Get-Content -LiteralPath $metaPath4 -Raw | ConvertFrom-Json
  Assert-Condition ([string]$meta4.docker_server -match "^[0-9]") "fallback metadata docker_server was populated via shim delegation"

  # ------------------------------------------------------------- Secret scan
  Write-Step "Checking output artifacts for secret-like strings"
  $artifacts = @(Get-ChildItem -LiteralPath $OutputRoot -Recurse -File | Where-Object { $_.Extension -in @(".csv", ".json", ".log") })
  $secretPattern = '(?i)(INTERNAL_SERVICE_KEY|MONGODB_URI|SUPABASE|GRAFANA_ADMIN_PASSWORD|\bpassword\s*[=:]|\bsecret\s*[=:]|Bearer\s+[A-Za-z0-9._-]{8,}|mongodb(?:\+srv)?://[^/\s]+:[^@\s]+@)'
  foreach ($artifact in $artifacts) {
    $content = [string](Get-Content -LiteralPath $artifact.FullName -Raw)
    $hasSecret = [System.Text.RegularExpressions.Regex]::IsMatch(
      $content, $secretPattern, [System.Text.RegularExpressions.RegexOptions]::IgnoreCase
    )
    Assert-Condition (-not $hasSecret) "no secret-like strings in $($artifact.Name)"
  }

  Write-Host "EXECUTION_HARNESS_PASS"
  Write-Host "Artifacts: $OutputRoot"
} catch {
  Write-Host "EXECUTION_HARNESS_FAIL: $($_.Exception.Message)"
  exit 1
}
