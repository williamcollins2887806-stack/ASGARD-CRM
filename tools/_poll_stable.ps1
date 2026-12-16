$ErrorActionPreference = 'Continue'
Set-Location 'C:\Users\Nikita-ASGARD\ASGARD-CRM'
for ($i = 1; $i -le 25; $i++) {
  $h1 = (Get-FileHash 'src\routes\payment-invoices.js' -Algorithm SHA256).Hash.Substring(0,8)
  $h2 = (Get-FileHash 'src\services\approvalService.js' -Algorithm SHA256).Hash.Substring(0,8)
  node --check 'src\routes\payment-invoices.js' 2>&1 | Out-Null
  $c1 = $LASTEXITCODE
  node --check 'src\services\approvalService.js' 2>&1 | Out-Null
  $c2 = $LASTEXITCODE
  $t = Get-Date -Format 'HH:mm:ss'
  Write-Host "$t route=$h1($c1) svc=$h2($c2)"
  if ($c1 -eq 0 -and $c2 -eq 0) {
    Start-Sleep -Seconds 30
    $h1b = (Get-FileHash 'src\routes\payment-invoices.js' -Algorithm SHA256).Hash.Substring(0,8)
    $h2b = (Get-FileHash 'src\services\approvalService.js' -Algorithm SHA256).Hash.Substring(0,8)
    if ($h1b -eq $h1 -and $h2b -eq $h2) { Write-Host 'STABLE_GREEN'; break }
  }
  Start-Sleep -Seconds 10
}
