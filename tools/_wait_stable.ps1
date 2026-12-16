$ErrorActionPreference = 'Continue'
Set-Location 'C:\Users\Nikita-ASGARD\ASGARD-CRM'
$files = @('src\routes\payment-invoices.js','src\services\approvalService.js','src\services\doc-approval-ttl.js','src\services\payment-mail.js','src\routes\files.js','public\assets\js\procurement-page.js','public\mobile-app\src\pages\MyRequests.jsx')
for ($i = 1; $i -le 40; $i++) {
  $h = @()
  foreach ($f in $files) { $h += (Get-FileHash $f -Algorithm SHA256).Hash.Substring(0,8) }
  $c1 = 0; node --check 'src\routes\payment-invoices.js' 2>&1 | Out-Null; $c1 = $LASTEXITCODE
  node --check 'src\services\approvalService.js' 2>&1 | Out-Null; $c2 = $LASTEXITCODE
  node --check 'src\routes\files.js' 2>&1 | Out-Null; $c3 = $LASTEXITCODE
  $sig = ($h -join ',')
  if ($sig -eq $global:prevSig -and $c1 -eq 0 -and $c2 -eq 0 -and $c3 -eq 0) { $stable++ } else { $stable = 0 }
  $global:prevSig = $sig
  Write-Host ((Get-Date -Format 'HH:mm:ss') + " stable=$stable chk=$c1$c2$c3 " + $sig)
  if ($stable -ge 6) { Write-Host 'STABLE'; break }
  Start-Sleep -Seconds 10
}
