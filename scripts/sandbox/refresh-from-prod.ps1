# Copy the real app's data into the SANDBOX (run from the Windows laptop, which
# has SSH to both servers). The prod side is the same read-only dump the local
# refresh uses (scripts/dump-prod.sh); the sandbox side is load-dump.sh.
#
#   powershell -ExecutionPolicy Bypass -File scripts\sandbox\refresh-from-prod.ps1 -Sandbox ubuntu@<sandbox-ip> [-SandboxKey <pem>]
#
# Everything staff did in the sandbox is replaced. Tell them first.
param(
  [Parameter(Mandatory = $true)][string]$Sandbox,
  [string]$SandboxKey = "C:\Users\jason\Downloads\LightsailDefaultKey-us-east-2.pem",
  [string]$ProdKey    = "C:\Users\jason\Downloads\LightsailDefaultKey-us-east-2.pem",
  [string]$Prod       = "ubuntu@18.216.187.68"
)
$ErrorActionPreference = "Stop"
$Local = Join-Path $env:TEMP "prod_dump.sql.gz"
$Note  = "copy of the real app " + (Get-Date -Format "M/d")

Write-Host "1/4  Dumping prod (read-only)..." -ForegroundColor Cyan
ssh -i $ProdKey $Prod "bash ~/apps/myapp/scripts/dump-prod.sh"
Write-Host "2/4  Downloading..." -ForegroundColor Cyan
scp -i $ProdKey "${Prod}:/tmp/prod_dump.sql.gz" "$Local"
ssh -i $ProdKey $Prod "rm -f /tmp/prod_dump.sql.gz"
Write-Host "3/4  Uploading to the sandbox..." -ForegroundColor Cyan
scp -i $SandboxKey "$Local" "${Sandbox}:/tmp/prod_dump.sql.gz"
Remove-Item "$Local" -ErrorAction SilentlyContinue
Write-Host "4/4  Loading into the sandbox..." -ForegroundColor Cyan
ssh -i $SandboxKey $Sandbox "bash ~/apps/myapp/scripts/sandbox/load-dump.sh '$Note'"
Write-Host "`nDone: the sandbox now holds a $Note." -ForegroundColor Green
