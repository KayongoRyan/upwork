<#
.SYNOPSIS
Read-only Docker/Compose storage growth check for CPMIS.

.DESCRIPTION
Collects bounded storage evidence: docker system df, CPMIS container log file sizes,
and configured retention/logging settings. Does not delete or modify anything.
#>
[CmdletBinding()]
param(
  [string]$ComposeEnvFile = ".env.docker"
)

$ErrorActionPreference = 'Stop'

function Invoke-Docker([string[]]$DockerArgs) {
  $out = & docker @DockerArgs 2>&1
  if ($LASTEXITCODE -ne 0) {
    throw "docker $($DockerArgs -join ' ') failed: $($out | Out-String)"
  }
  return ($out | Out-String)
}

Write-Output "== Docker disk usage =="
Invoke-Docker @('system','df')

Write-Output "`n== Docker disk usage (verbose) =="
Invoke-Docker @('system','df','-v')

Write-Output "`n== CPMIS container log config (bounded?) =="
$names = @('cpmis-frontend','cpmis-api','cpmis-internal','cpmis-worker','cpmis-mongo','cpmis-prometheus','cpmis-grafana','cpmis-alertmanager')
foreach ($name in $names) {
  try {
    $row = & docker inspect --format "{{.Name}} log={{.HostConfig.LogConfig.Type}} cfg={{json .HostConfig.LogConfig.Config}} logPath={{.LogPath}}" $name 2>&1
    if ($LASTEXITCODE -ne 0) { Write-Output "$name (not found/running)"; continue }
    Write-Output ($row | Out-String).TrimEnd()
  } catch {
    Write-Output "$name inspect-error=$($_.Exception.Message)"
  }
}

Write-Output "`n== CPMIS volume list =="
Invoke-Docker @('volume','ls','--filter','label=com.docker.compose.project=cpmis')

Write-Output "`n== Prometheus/Alertmanager retention args =="
foreach ($name in @('cpmis-prometheus','cpmis-alertmanager')) {
  try {
    $row = & docker inspect --format "{{.Name}} args={{json .Args}}" $name 2>&1
    if ($LASTEXITCODE -ne 0) { Write-Output "$name (not found/running)"; continue }
    Write-Output ($row | Out-String).TrimEnd()
  } catch {
    Write-Output "$name inspect-error=$($_.Exception.Message)"
  }
}

Write-Output "`n== Notes =="
Write-Output "- This script is read-only. It does not prune, delete volumes, or remove containers/images."
Write-Output "- Docker named volumes have no portable Compose size quota; monitor host disk and volume growth."
Write-Output "- Prometheus/Alertmanager retention and Docker log rotation are config-bounded; mongo/grafana/uploads volume data growth is not quota-capped."
