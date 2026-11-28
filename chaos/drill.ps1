# Live failure drills (Sprint 5). Run from the repo root with the k6 runners deployed:
#   .\chaos\drill.ps1 -Event kmd29111 -Name drill1                       # region kill
#   .\chaos\drill.ps1 -Event <id> -Name s1 -Fault witness                 # Mumbai's lease loop cut off from the witness
#   .\chaos\drill.ps1 -Event <id> -Name s2 -Fault witness -ClockOffsetMs -30000       # + Mumbai clock 30 s behind
#   .\chaos\drill.ps1 -Event <id> -Name s3 -Fault witness -LeaseClockOffsetMs 30000   # + lease host 30 s ahead of API host
#   .\chaos\drill.ps1 -Event <id> -Name f1 -Fault fis                     # AWS FIS: pause replication into Mumbai 2 min
#   .\chaos\drill.ps1 -Event <id> -Name gd -Fault witness -ReplicationLagMs 3000 -ClockOffsetMs 500 -AlsoFisAt 60  # game day
#   .\chaos\drill.ps1 -Event <id> -Name r5 -Fault none -ReplicationLagMs 5000         # replication lag, both regions
# -Fault witness / offsets / lag need a stack deployed with SEATLOCK_CHAOS=1 (src/chaos.ts).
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
  [int]$Blocks = 60,
  [ValidateSet('kill', 'witness', 'fis', 'none')][string]$Fault = 'kill',
  [int]$ClockOffsetMs = 0,
  [int]$LeaseClockOffsetMs = 0,
  [int]$ReplicationLagMs = 0,
  # Game day: also start the AWS FIS replication pause at this second (0 = don't).
  [int]$AlsoFisAt = 0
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
# From here on, a native command writing to stderr must not abort the drill half-way
# (PowerShell 5.1 turns 2>&1 stderr into errors; with 'Stop' that killed a drill mid-hand-back).
$ErrorActionPreference = 'Continue'

function Set-Chaos([string]$region, [switch]$blocked) {
  $a = @('--filter', '@seatlock/chaos', 'set-chaos', '--region', $region)
  if ($region -eq 'ap-south-1') {
    # '--x=value' form: a negative value passed separately is read as an option name.
    $a += @("--clock-offset=$ClockOffsetMs", "--lease-clock-offset=$LeaseClockOffsetMs")
  }
  $a += "--replication-lag=$ReplicationLagMs"
  if ($blocked) { $a += '--witness-blocked' }
  pnpm @a 2>&1 | Select-String 'CHAOS|Error' | ForEach-Object { Write-Step $_ }
}
$knobs = $ClockOffsetMs -ne 0 -or $LeaseClockOffsetMs -ne 0 -or $ReplicationLagMs -ne 0
if ($knobs) {
  Set-Chaos 'ap-south-1'
  if ($ReplicationLagMs -ne 0) { Set-Chaos 'ap-south-2' }
  Start-Sleep -Seconds 5 # let every function pick the knobs up (2 s cache)
}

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
if ($AlsoFisAt -gt 0) {
  $fisJob = Start-Job -ScriptBlock {
    param($root, $at)
    Set-Location $root
    Start-Sleep -Seconds $at
    "$(Get-Date -Format o) FIS (game day) starting"
    pnpm --filter @seatlock/chaos fis --region ap-south-1 2>&1 | Select-String 'FIS|Error'
  } -ArgumentList $root, $AlsoFisAt
}

if ($Fault -eq 'fis') {
  # Real fault: AWS FIS pauses DynamoDB replication into Mumbai for 2 min (FIS isn't offered in Hyderabad) (Seatlock-Chaos).
  # No takeover is expected (both regions stay healthy), so no restore / hand-back.
  while (((Get-Date) - $t0).TotalSeconds -lt $KillAt) { Start-Sleep -Milliseconds 200 }
  Write-Step 'KILL ap-south-1 replication (fault=fis)'
  pnpm --filter @seatlock/chaos fis --region ap-south-1 2>&1 | Select-String 'FIS|Error' | ForEach-Object { Write-Step $_ }
  Write-Step 'RESTORE ap-south-1 replication (FIS ended)'
} elseif ($Fault -ne 'none') {
  while (((Get-Date) - $t0).TotalSeconds -lt $KillAt) { Start-Sleep -Milliseconds 200 }
  Write-Step "KILL ap-south-1 (fault=$Fault)"
  if ($Fault -eq 'kill') {
    pnpm --filter @seatlock/chaos kill-region --region ap-south-1 2>&1 | Select-String 'KILLED|concurrency|Error' | ForEach-Object { Write-Step $_ }
  } else {
    Set-Chaos 'ap-south-1' -blocked
  }

  while (((Get-Date) - $t0).TotalSeconds -lt $RestoreAt) { Start-Sleep -Milliseconds 200 }
  Write-Step 'RESTORE ap-south-1'
  if ($Fault -eq 'kill') {
    pnpm --filter @seatlock/chaos kill-region --region ap-south-1 --restore 2>&1 | Select-String 'RESTORED|Error' | ForEach-Object { Write-Step $_ }
  } else {
    pnpm --filter @seatlock/chaos set-chaos --region ap-south-1 --clear 2>&1 | Select-String 'CHAOS|Error' | ForEach-Object { Write-Step $_ }
    Start-Sleep -Seconds 3
  }

  Write-Step 'HAND-BACK start'
  pnpm --filter @seatlock/booking hand-back --home ap-south-1 --holder ap-south-2 --timeout 300 2>&1 | ForEach-Object { Write-Step "hand-back $_" }
  Write-Step 'HAND-BACK end'
}

Wait-Job $load | Out-Null
Receive-Job $load | Select-String -NotMatch '"k6 running"|waiting for SSM' | ForEach-Object { Add-Content -Path $log -Value $_; $_ }
if ($AlsoFisAt -gt 0) {
  Wait-Job $fisJob -Timeout 300 | Out-Null
  Receive-Job $fisJob | ForEach-Object { Write-Step "gameday $_" }
}
Stop-Job $watcher -ErrorAction SilentlyContinue
Receive-Job $watcher | Select-Object -Last 3
if ($knobs) {
  foreach ($r in 'ap-south-1', 'ap-south-2') {
    pnpm --filter @seatlock/chaos set-chaos --region $r --clear 2>&1 | Select-String 'CHAOS|Error' | ForEach-Object { Write-Step $_ }
  }
}
Write-Step 'DRILL DONE'
