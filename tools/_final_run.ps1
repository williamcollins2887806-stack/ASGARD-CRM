$ErrorActionPreference = 'Continue'
Set-Location 'C:\Users\Nikita-ASGARD\ASGARD-CRM'
$files = @('src\routes\payment-invoices.js','src\services\approvalService.js','src\routes\files.js','src\services\doc-approval-ttl.js','src\services\payment-mail.js')
$h0 = @(); foreach ($f in $files) { $h0 += (Get-FileHash $f -Algorithm SHA256).Hash.Substring(0,16) }
Write-Host ('HASH_BEFORE ' + ($h0 -join ','))
Write-Host '===================== barrier_live ====================='
node tools\_barrier_live.js 2>&1 | Out-File -Encoding utf8 tools\_r_barrier.txt
Get-Content tools\_r_barrier.txt | Select-Object -Last 25
Write-Host '===================== seq_http ====================='
node tools\_seq_http.js 2>&1 | Out-File -Encoding utf8 tools\_r_seq.txt
Get-Content tools\_r_seq.txt
Write-Host '===================== race_sweep ====================='
node tools\_race_sweep.js 2>&1 | Out-File -Encoding utf8 tools\_r_race.txt
Get-Content tools\_r_race.txt | Select-Object -Last 6
Write-Host '===================== fk_chain ====================='
node tools\_fk_chain.js 2>&1 | Out-File -Encoding utf8 tools\_r_fk.txt
Get-Content tools\_r_fk.txt
Write-Host '===================== verifier ====================='
node tools\audit_d560l_verifier.js 2>&1 | Out-File -Encoding utf8 tools\_r_ver.txt
Get-Content tools\_r_ver.txt | Select-String -Pattern '^(FAIL|PASS=)' | ForEach-Object { $_.Line }
$h1 = @(); foreach ($f in $files) { $h1 += (Get-FileHash $f -Algorithm SHA256).Hash.Substring(0,16) }
Write-Host ('HASH_AFTER  ' + ($h1 -join ','))
if (($h0 -join ',') -eq ($h1 -join ',')) { Write-Host 'HASH_STABLE=YES' } else { Write-Host 'HASH_STABLE=NO' }
