# =========================================================================
# Desk Core · PC 端远程 72 小时稳定性与内存监控脚本 (scripts/soak-monitor-pc.ps1)
# - 默认纯局域网 HTTP 监控（无需 ADB）：记录平板真实 MemAvailable、占用率、uptime 断崖重启与延迟
# - 传入 -AdbTarget <IP:PORT> 时额外深度采集：/proc/meminfo、Desk Voice / Via / Termux 真实 PSS 与 lmkd 杀进程事件
#
# 示例：
#   .\scripts\soak-monitor-pc.ps1 -CoreUrl http://192.168.1.100:8890 -Once
#   .\scripts\soak-monitor-pc.ps1 -CoreUrl http://192.168.1.100:8890 -Hours 72 -IntervalSec 300
#   .\scripts\soak-monitor-pc.ps1 -CoreUrl http://192.168.1.100:8890 -AdbTarget 192.168.1.100:38843 -Hours 72
# =========================================================================

param(
  [string]$CoreUrl = 'http://192.168.1.100:8890',
  [string]$Token = '',
  [string]$AdbTarget = '',
  [string]$AdbPath = '',
  [int]$Hours = 72,
  [int]$IntervalSec = 300,
  [switch]$Once,
  [switch]$Summary
)

$ErrorActionPreference = 'Continue'
$CoreUrl = $CoreUrl.TrimEnd('/')
$RootDir = Split-Path -Parent $PSScriptRoot
$DataDir = Join-Path $RootDir 'data'
if (-not (Test-Path $DataDir)) { New-Item -ItemType Directory -Path $DataDir -Force | Out-Null }
$CsvFile = Join-Path $DataDir 'soak-pc.csv'
$EventLog = Join-Path $DataDir 'soak-pc-events.log'

if (-not $AdbPath) {
  $candidate = Join-Path (Split-Path -Parent $RootDir) 'android-sdk\platform-tools\adb.exe'
  if (Test-Path $candidate) { $AdbPath = $candidate } else { $AdbPath = 'adb' }
}

function Show-SoakSummary {
  if (-not (Test-Path $CsvFile)) {
    Write-Output "[soak-pc] 未找到采样文件: $CsvFile"
    return
  }
  $rows = @(Import-Csv $CsvFile)
  if (-not $rows -or $rows.Count -eq 0) {
    Write-Output '[soak-pc] 尚无采样记录'
    return
  }
  $okRows = @($rows | Where-Object { $_.http_ok -eq '1' })
  $failCount = $rows.Count - $okRows.Count
  $memPcts = @($okRows | ForEach-Object { [double]$_.edge_mem_pct } | Where-Object { $_ -gt 0 })
  $maxPct = if ($memPcts.Count -gt 0) { ($memPcts | Measure-Object -Maximum).Maximum } else { 0 }
  $minAvail = @($okRows | Where-Object { $_.edge_avail_gb -ne '-' -and $_.edge_avail_gb -ne '' } | ForEach-Object { [double]$_.edge_avail_gb })
  $minAvailVal = if ($minAvail.Count -gt 0) { ($minAvail | Measure-Object -Minimum).Minimum } else { $null }
  $restarts = @($rows | Where-Object { $_.uptime_reset -eq '1' }).Count
  $last = $rows[-1]
  Write-Output '=== Desk Core PC-Side Soak Summary ==='
  Write-Output ("Range        : $($rows[0].timestamp) -> $($last.timestamp) ($($rows.Count) samples)")
  Write-Output ("HTTP Fails   : $failCount | Uptime Resets: $restarts | Last Mode: $($last.mode)")
  Write-Output ("Edge MemPct  : max=${maxPct}% (last=$($last.edge_mem_pct)%, source=$($last.mem_source))")
  if ($null -ne $minAvailVal) {
    Write-Output ("Min AvailGB  : ${minAvailVal} GB (last=$($last.edge_avail_gb) GB)")
  }
  if ($last.voice_pss_mb -ne '-') {
    Write-Output ("Last PSS (MB): DeskVoice=$($last.voice_pss_mb) | Via=$($last.via_pss_mb) | Termux=$($last.termux_pss_mb) | lmkdEvents=$($last.lmkd_events)")
  }
}

if ($Summary) {
  Show-SoakSummary
  exit 0
}

if (-not (Test-Path $CsvFile)) {
  'timestamp,http_ok,http_ms,mode,uptime_sec,uptime_reset,edge_mem_pct,edge_used_gb,edge_avail_gb,mem_source,pc_latency_ms,adb_avail_mb,voice_pss_mb,via_pss_mb,termux_pss_mb,lmkd_events' | Out-File -FilePath $CsvFile -Encoding utf8
}

$script:prevUptime = -1

function Get-PkgPssMb([string]$pkg) {
  try {
    $out = & $AdbPath -s $AdbTarget shell dumpsys meminfo $pkg 2>$null
    $m = ($out | Select-String -Pattern 'TOTAL PSS:\s+(\d+)|TOTAL\s+(\d+)' | Select-Object -First 1)
    if ($m) {
      $kb = if ($m.Matches[0].Groups[1].Value) { [double]$m.Matches[0].Groups[1].Value } else { [double]$m.Matches[0].Groups[2].Value }
      return [math]::Round($kb / 1024.0, 1)
    }
  } catch {}
  return '-'
}

function Invoke-SampleOnce {
  $ts = (Get-Date).ToString('yyyy-MM-ddTHH:mm:ssK')
  $headers = @{}
  if ($Token) { $headers['X-DeskHub-Token'] = $Token }

  $httpOk = 0
  $httpMs = -1
  $mode = 'down'
  $uptime = -1
  $uptimeReset = 0
  $memPct = -1
  $usedGb = '-'
  $availGb = '-'
  $memSource = '-'
  $pcLat = -1

  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  try {
    $st = Invoke-RestMethod -Uri "$CoreUrl/api/status" -Headers $headers -TimeoutSec 5
    $sw.Stop()
    $httpOk = 1
    $httpMs = [int]$sw.ElapsedMilliseconds
    $c = $st.core
    $mode = if ($c.mode) { $c.mode } else { 'unknown' }
    $uptime = if ($null -ne $c.edge.uptimeSec) { [int]$c.edge.uptimeSec } else { -1 }
    $memPct = if ($null -ne $c.edge.memPercent) { $c.edge.memPercent } else { -1 }
    $usedGb = if ($null -ne $c.edge.memUsedGB) { $c.edge.memUsedGB } else { '-' }
    $availGb = if ($null -ne $c.edge.memAvailableGB) { $c.edge.memAvailableGB } else { '-' }
    $memSource = if ($c.edge.memSource) { $c.edge.memSource } else { 'legacy-freemem' }
    $pcLat = if ($null -ne $c.pcLatencyMs) { $c.pcLatencyMs } else { -1 }

    if ($script:prevUptime -gt 0 -and $uptime -ge 0 -and $uptime -lt $script:prevUptime) {
      $uptimeReset = 1
      "[$ts] ALERT: Desk Core uptime dropped ($($script:prevUptime) -> $uptime)" | Out-File -FilePath $EventLog -Append -Encoding utf8
    }
    if ($uptime -ge 0) { $script:prevUptime = $uptime }
  } catch {
    $sw.Stop()
    "[$ts] ALERT: HTTP poll failed: $($_.Exception.Message)" | Out-File -FilePath $EventLog -Append -Encoding utf8
  }

  $adbAvailMb = '-'
  $voicePss = '-'
  $viaPss = '-'
  $termuxPss = '-'
  $lmkdEvents = '-'

  if ($AdbTarget) {
    try {
      $memRaw = & $AdbPath -s $AdbTarget shell cat /proc/meminfo 2>$null
      $mAvail = ($memRaw | Select-String -Pattern '^MemAvailable:\s+(\d+)' | Select-Object -First 1)
      if ($mAvail) { $adbAvailMb = [math]::Round(([double]$mAvail.Matches[0].Groups[1].Value) / 1024.0, 1) }
      $voicePss = Get-PkgPssMb 'com.deskcore.voice'
      $viaPss = Get-PkgPssMb 'mark.via'
      $termuxPss = Get-PkgPssMb 'com.termux'
      $lmkdCmd = 'ev=$(logcat -d -b events 2>/dev/null | grep -E "am_kill|am_low_memory" | wc -l); kr=$(logcat -d -b kernel 2>/dev/null | grep -iE "lowmemorykiller|lmkd" | wc -l); echo "$((ev + kr))"'
      $lmkdOut = & $AdbPath -s $AdbTarget shell $lmkdCmd 2>$null
      if ($lmkdOut) {
        $parsedCnt = ($lmkdOut | Out-String).Trim()
        if ($parsedCnt -match '^\d+$') { $lmkdEvents = $parsedCnt }
      }
    } catch {}
  }

  $line = "$ts,$httpOk,$httpMs,$mode,$uptime,$uptimeReset,$memPct,$usedGb,$availGb,$memSource,$pcLat,$adbAvailMb,$voicePss,$viaPss,$termuxPss,$lmkdEvents"
  $line | Out-File -FilePath $CsvFile -Append -Encoding utf8
  Write-Output "[soak-pc] $line"
}

if ($Once) {
  Invoke-SampleOnce
  Show-SoakSummary
  exit 0
}

$totalSamples = [math]::Max(1, [int][math]::Floor(($Hours * 3600) / $IntervalSec))
Write-Output "[soak-pc] Starting ${Hours}h remote soak monitor -> $CoreUrl (interval=${IntervalSec}s, samples=${totalSamples}, csv=${CsvFile})"
for ($i = 1; $i -le $totalSamples; $i++) {
  Invoke-SampleOnce
  if ($i -lt $totalSamples) { Start-Sleep -Seconds $IntervalSec }
}
Show-SoakSummary
