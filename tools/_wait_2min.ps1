$ErrorActionPreference = 'Continue'
Set-Location 'C:\Users\Nikita-ASGARD\ASGARD-CRM'
$files = @('src\routes\payment-invoices.js','src\services\approvalService.js','src\routes\files.js','src\services\doc-approval-ttl.js','src\services\payment-mail.js','src\services\doc-registry-upsert.js')
$stable = 0
for ($i = 1; $i -le 90; $i++) {
  $h = @(); foreach ($f in $files) { $h += (Get-FileHash $f -Algorithm SHA256).Hash.Substring(0,8) }
  $sig = ($h -join ',')
  node --check 'src\routes\payment-invoices.js' 2>&1 | Out-Null; $c1 = $LASTEXITCODE
  node --check 'src\services\approvalService.js' 2>&1 | Out-Null; $c2 = $LASTEXITCODE
  if ($sig -eq $global:prevSig -and $c1 -eq 0 -and $c2 -eq 0) { $stable++ } else { $stable = 0 }
  $global:prevSig = $sig
  Write-Host ((Get-Date -Format 'HH:mm:ss') + " stable=$stable chk=$c1$c2 " + $sig)
  if ($stable -ge 12) { Write-Host 'STABLE_2MIN'; break }
  Start-Sleep -Seconds 10
}
