# Detached restart + health verification for @zyfgood/dsh-mobile
# Run by Scheduled Task so it survives the DSH host being killed.
$ErrorActionPreference = 'Continue'
$log = 'D:\DSHProjects\dsh-mobile\.restart-verify.log'
function Log($m) { "$([DateTime]::Now.ToString('yyyy-MM-dd HH:mm:ss')) $m" | Out-File -FilePath $log -Append -Encoding utf8 }

Log '=== restart task started ==='
Start-Sleep -Seconds 5

# 1. Kill all DeepSeek Harness processes (Electron main + children)
$procs = Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue
if ($procs) {
  Log ("killing " + $procs.Count + " process(es)")
  $procs | Stop-Process -Force
  $deadline = (Get-Date).AddSeconds(30)
  while ((Get-Date) -lt $deadline) {
    if (-not (Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue)) { break }
    Start-Sleep -Milliseconds 500
  }
  Log 'all DSH processes exited'
} else {
  Log 'no running DeepSeek Harness process found'
}

# 2. Relaunch the desktop app
Start-Sleep -Seconds 2
try {
  Start-Process -FilePath 'D:\DeepSeekHarness\DeepSeek Harness.exe' -WorkingDirectory 'D:\DeepSeekHarness'
  Log 'relaunched DeepSeek Harness'
} catch {
  Log ("RELUNCH FAILED: " + $_.Exception.Message)
  exit 1
}

# 3. Poll dsh-mobile health endpoint until it answers (plugin loads at startup)
$ok = $false
$deadline = (Get-Date).AddSeconds(180)
while ((Get-Date) -lt $deadline) {
  Start-Sleep -Seconds 3
  try {
    $r = Invoke-WebRequest -Uri 'http://127.0.0.1:35888/api/health' -UseBasicParsing -TimeoutSec 5
    if ($r.StatusCode -eq 200) {
      $ok = $true
      Log ("health OK (200): " + $r.Content)
      break
    }
  } catch {}
}
if ($ok) {
  Log 'VERIFIED: dsh-mobile service is running on port 35888'
} else {
  Log 'FAILED: /api/health did not answer within 180s - check DSH host logs for [dsh-mobile]'
}
