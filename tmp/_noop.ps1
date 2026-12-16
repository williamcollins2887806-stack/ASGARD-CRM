$ErrorActionPreference = 'Continue'
$key = "$HOME/.ssh/asgard_crm_deploy"
$remote = 'root@92.242.61.184'

# Загружаем тесты (новые/правленые) на клон
$tests = @(
  'tests/mimir-data-completeness.test.js',
  'tests/mimir-pagination.test.js',
  'tests/mimir-analysis-decision.test.js',
  'tests/mimir-crm-harness.test.js',
  'tests/mimir-agent.test.js',
  'tests/mimir-parity-medium.test.js',
  'tests/mimir-multi-attach.test.js',
  'tests/mimir-rbac-pm.test.js'
)
foreach ($t in $tests) {
  $src = Join-Path $PWD $t
  if (-not (Test-Path $src)) { Write-Host "SKIP $t"; continue }
  scp -q -i $key -o BatchMode=yes "/var/www/asgard-clone/$t" "${remote}:/tmp/check" 2>$null
}
Write-Host "тесты уже в архиве (из _my_files.txt), проверим наличие"
