# Live region-kill drill (Sprint 5). Run from the repo root with the k6 runners deployed:
#   .\chaos\drill.ps1 -Event kmd29111 -Name drill1
#
# Timeline (seconds after the load starts; k6 starts ~20 s after run.ts does):
#   0      buyers arrive at -BuyerRate/s, split across Mumbai and Hyderabad, with client failover
#   Kill   Mumbai killed (chaos/kill-region.ts): no Lambda runs, in-flight calls denied
#   ...    Hyderabad's lease loop takes Mumbai's slot after L + margin and sells its blocks
#   Restore Mumbai's functions come back FENCED (slot still held by Hyderabad)
#   then   scripts/hand-back.ts returns the blocks, waits for replication, returns the slot
#   end    k6 finishes, history checker runs; the watcher records the whole timeline
param(
  [Parameter(Mandatory = $true)][string]$Event,
  [string]$Name = "drill-$(Get-Date -Format 'HHmmss')",
  [int]$BuyerRate = 15,
  [string]$HoldFor = '230s',
  [int]$KillAt = 45,
  [int]$RestoreAt = 125,
  [int]$Blocks = 60
)
$ErrorActionPreference = 'Stop'
$root = (Get-Location).Path
. .\scripts\aws-env.ps1 | Out-Null
$log = Join-Path $root "chaos\results\$Name.log"
New-Item -ItemType Directory -Force (Join-Path $root 'chaos\results') | Out-Null
function Write-Step($msg) {
  $line = "$(Get-Date -Format o) $msg"
  Write-Host $line
  Add-Content -Path $log -Value $line
}

# Pre-flight: both regions must be healthy and holding their OWN slot, or the drill would
# measure a takeover that already happened (drill 1 did exactly that, see ADR-0013).
foreach ($label in 'mum', 'hyd') {
  $h = $null
  try { $h = Invoke-RestMethod "https://api-$label.seatlock.link/health" } catch { }
  if (-not $h -or -not $h.ok -or $h.fence.status -ne 'ACTIVE') {
    throw "pre-flight: $label is not healthy/ACTIVE ($($h | ConvertTo-Json -Compress)). Fix before drilling."
  }
}
Write-Step 'PRE-FLIGHT ok: both regions ACTIVE on their own slots'

$watcher = Start-Job -ScriptBlock {
  param($root, $name)
  Set-Location $root
  pnpm --filter @seatlock/chaos watch-failover --name $name --seconds 720 2>&1
} -ArgumentList $root, $Name

$load = Start-Job -ScriptBlock {
  param($root, $event, $rate, $holdFor, $blocks, $name)
  Set-Location (Join-Path $root 'loadtest')
  pnpm exec tsx run.ts --label $name --event $event --mode SEATED `
    --bases 'https://api-mum.seatlock.link,https://api-hyd.seatlock.link' --failover `
    --blocks $blocks --block-size 50 --join-rate 0 --buyer-rate $rate --ramp 10s `
    --hold-for $holdFor --gw https://gw.seatlock.link 2>&1
} -ArgumentList $root, $Event, $BuyerRate, $HoldFor, $Blocks, $Name

# Wait for k6 to actually start, then time everything from there.
while (-not ((Receive-Job $load -Keep) -match 'k6 started')) { Start-Sleep -Seconds 1 }
$t0 = Get-Date
Write-Step "LOAD STARTED event=$Event rate=$BuyerRate/s"

while (((Get-Date) - $t0).TotalSeconds -lt $KillAt) { Start-Sleep -Milliseconds 200 }
Write-Step 'KILL ap-south-1'
pnpm --filter @seatlock/chaos kill-region --region ap-south-1 2>&1 | Select-String 'KILLED|concurrency|Error' | ForEach-Object { Write-Step $_ }

while (((Get-Date) - $t0).TotalSeconds -lt $RestoreAt) { Start-Sleep -Milliseconds 200 }
Write-Step 'RESTORE ap-south-1'
pnpm --filter @seatlock/chaos kill-region --region ap-south-1 --restore 2>&1 | Select-String 'RESTORED|Error' | ForEach-Object { Write-Step $_ }

Write-Step 'HAND-BACK start'
pnpm --filter @seatlock/booking hand-back --home ap-south-1 --holder ap-south-2 --timeout 300 2>&1 | ForEach-Object { Write-Step "hand-back $_" }
Write-Step 'HAND-BACK end'

Wait-Job $load | Out-Null
Receive-Job $load | Select-String -NotMatch '"k6 running"|waiting for SSM' | ForEach-Object { Add-Content -Path $log -Value $_; $_ }
Stop-Job $watcher -ErrorAction SilentlyContinue
Receive-Job $watcher | Select-Object -Last 3
Write-Step 'DRILL DONE'
