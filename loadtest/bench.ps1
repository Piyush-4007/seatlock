# Sprint 5 benchmark: the four designs on the SAME storm (1,000 seats; 0 -> 250 buyers/s in
# 10 s, held 20 s; buyers pick random seats), 3 runs each. Run from the repo root with the
# k6 runners, the regional stacks (session limits) and Seatlock-B3 deployed:
#   .\loadtest\bench.ps1 -Tag 2913 -B3Mum <url> -B3Sin <url>
#   B1  single region: every block owned by Mumbai, all buyers on api-mum, no wait for Hyderabad
#   B2  naive active-active: either region sells any seat (built to oversell)
#   B3  DynamoDB multi-Region strong consistency (Mumbai + Singapore replicas): seat claim only
#   B4  Seatlock escrow
param(
  [Parameter(Mandatory = $true)][string]$Tag,
  [Parameter(Mandatory = $true)][string]$B3Mum,
  [Parameter(Mandatory = $true)][string]$B3Sin,
  [int]$Runs = 3,
  [string]$Only = ''
)
$root = (Get-Location).Path
$mum = 'https://api-mum.seatlock.link'
$hyd = 'https://api-hyd.seatlock.link'
$common = @('--capacity', '1000', '--block-size', '50', '--queue-shards', '16', '--admit-rate', '2000',
  '--admit-burst', '100000', '--armed-minutes', '180')
$designs = @(
  @{ name = 'B1'; extra = @('--mode', 'SEATED', '--single'); bases = $mum },
  @{ name = 'B2'; extra = @('--mode', 'SEATED', '--split', '0.5', '--naive'); bases = "$mum,$hyd" },
  @{ name = 'B3'; extra = $null; bases = "$($B3Mum.TrimEnd('/')),$($B3Sin.TrimEnd('/'))" },
  @{ name = 'B4'; extra = @('--mode', 'SEATED', '--split', '0.5'); bases = "$mum,$hyd" }
)
foreach ($d in $designs) {
  if ($Only -and $d.name -ne $Only) { continue }
  for ($i = 1; $i -le $Runs; $i++) {
    Set-Location $root
    . .\scripts\aws-env.ps1 | Out-Null
    $event = "bm$($d.name.ToLower())$Tag$i"
    if ($d.extra) {
      $argv = @('--filter', '@seatlock/booking', 'create-event', '--event', $event) + $d.extra + $common
      $out = pnpm @argv 2>&1
      if ($LASTEXITCODE -ne 0) { Write-Host "FAIL create $event"; $out | Select-Object -Last 5; continue }
      Start-Sleep -Seconds 5
    }
    Set-Location (Join-Path $root 'loadtest')
    $label = "bench-$($d.name)-$i"
    Write-Host "=== $label on $event"
    $runArgs = @('exec', 'tsx', 'run.ts', '--label', $label, '--event', $event, '--mode', 'SEATED',
      '--bases', $d.bases, '--blocks', '20', '--block-size', '50', '--join-rate', '0',
      '--buyer-rate', '250', '--ramp', '10s', '--hold-for', '20s', '--gw', 'https://gw.seatlock.link')
    if ($d.name -eq 'B3') { $runArgs += @('--script', 'k6/b3.js', '--checker', 'check-b3.ts') }
    pnpm @runArgs 2>&1 | Select-String -NotMatch '"k6 running"|waiting for SSM'
    # Quiet gap so each run's cost window (cost.ts: run + 2 min, per-minute sums) is its own.
    Start-Sleep -Seconds 180
  }
}
Set-Location $root
