$ErrorActionPreference = 'Continue'
Set-Location 'C:\Users\Nikita-ASGARD\ASGARD-CRM'
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*src/index.js*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Start-Sleep -Seconds 3
$env:DB_NAME = 'asgard_crm_clone'
$env:PORT = '3100'
Start-Process -FilePath 'node' -ArgumentList 'src/index.js' -WorkingDirectory 'C:\Users\Nikita-ASGARD\ASGARD-CRM' -WindowStyle Hidden -RedirectStandardOutput 'tools\_clone_server.log' -RedirectStandardError 'tools\_clone_server.err.log'
Start-Sleep -Seconds 20
try { Write-Host ('health=' + (Invoke-WebRequest -Uri 'http://127.0.0.1:3100/api/health' -UseBasicParsing -TimeoutSec 10).StatusCode) } catch { Write-Host ('health_err=' + $_.Exception.Message) }
Get-Content tools\_clone_server.err.log -TotalCount 3
