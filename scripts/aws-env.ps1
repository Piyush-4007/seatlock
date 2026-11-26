# Loads short-lived AWS credentials for the Seatlock account into THIS PowerShell session.
# Source of truth is the WSL `aws login` session + the `seatlock` profile (role
# OrganizationAccountAccessRole). Nothing is written to disk; creds expire with the role session.
#
# Usage (dot-source it):   . .\scripts\aws-env.ps1
param([string]$Profile = 'seatlock', [string]$Region = 'ap-south-1')

$lines = wsl.exe -d Ubuntu -- bash -lc "~/.local/bin/aws configure export-credentials --profile $Profile --format powershell"
if ($LASTEXITCODE -ne 0 -or -not $lines) {
  throw "Could not get credentials. Run: wsl -d Ubuntu -- bash -lc '~/.local/bin/aws login'"
}
foreach ($line in $lines) {
  if ($line -match '^\$Env:(AWS_[A-Z_]+)\s*=\s*"(.*)"\s*$') {
    Set-Item -Path "Env:$($Matches[1])" -Value $Matches[2]
  }
}
$env:AWS_REGION = $Region
$env:AWS_DEFAULT_REGION = $Region
Remove-Item Env:AWS_PROFILE -ErrorAction SilentlyContinue
Write-Host "AWS credentials loaded for profile '$Profile' (region $Region)."
