# Sprint 4 storm experiments (reproducible). Run from the repo root with runners deployed:
#   .\loadtest\storms.ps1 -Tag 280357
# Each run: ~6,250 buyers (0 -> 250 journeys/s in 10 s, held 20 s) against a 1,000-seat event,
# split across the two regional APIs unless noted. Credentials are refreshed before every run.
param([Parameter(Mandatory = $true)][string]$Tag, [string]$Only = '')

$mum = 'https://api-mum.seatlock.link'
$hyd = 'https://api-hyd.seatlock.link'
$both = "$mum,$hyd"
$hyd9mum1 = (@($hyd) * 9 + @($mum)) -join ','

$runs = @(
  @{ label = 'B2-naive-1';   event = "b2n$Tag";   bases = $both;     mode = 'SEATED'; blocks = 20 },
  @{ label = 'B2-naive-2';   event = "b2n${Tag}2"; bases = $both;    mode = 'SEATED'; blocks = 20 },
  @{ label = 'B4-escrow-1';  event = "b4e${Tag}1"; bases = $both;    mode = 'SEATED'; blocks = 20 },
  @{ label = 'B4-escrow-2';  event = "b4e${Tag}2"; bases = $both;    mode = 'SEATED'; blocks = 20 },
  @{ label = 'B4-escrow-3';  event = "b4e${Tag}3"; bases = $both;    mode = 'SEATED'; blocks = 20 },
  @{ label = 'B4-escrow-4';  event = "b4e${Tag}4"; bases = $both;    mode = 'SEATED'; blocks = 20 },
  @{ label = 'B4-escrow-5';  event = "b4e${Tag}5"; bases = $both;    mode = 'SEATED'; blocks = 20 },
  @{ label = 'G9-GA-90hyd';  event = "g9a$Tag";   bases = $hyd9mum1; mode = 'GA';     blocks = 0 },
  @{ label = 'G9-GA-100hyd'; event = "g9b$Tag";   bases = $hyd;      mode = 'GA';     blocks = 0 }
)

$root = (Get-Location).Path
foreach ($r in $runs) {
  if ($Only -and $r.label -notlike "*$Only*") { continue }
  Set-Location $root
  . .\scripts\aws-env.ps1 | Out-Null
  Set-Location (Join-Path $root 'loadtest')
  Write-Host "=== $($r.label) on $($r.event)"
  pnpm exec tsx run.ts --label $r.label --event $r.event --mode $r.mode --bases $r.bases `
    --blocks $r.blocks --block-size 50 --join-rate 0 --buyer-rate 250 --ramp 10s --hold-for 20s `
    --gw https://gw.seatlock.link 2>&1 | Select-String -NotMatch '"k6 running"|waiting for SSM'
}
Set-Location $root
