$ErrorActionPreference = 'Stop'
$list = @(
  'src/services/mimir-access.js',
  'src/services/data-access-matrix.js',
  'src/services/mimir-crm-harness.js',
  'src/services/mimir-crm-manifest.js',
  'src/services/mimir-chat-files.js',
  'src/services/mimir-agent-tools.js',
  'src/services/mimir-schema.js',
  'src/services/mimir-data.js',
  'src/services/mimir-chat.js',
  'src/services/mimir-context-budget.js',
  'src/services/pdf-ocr.js',
  'src/services/ai-provider.js',
  'src/services/mimir-conductor/semaphore.js',
  'src/services/mimir-tools-registry.js',
  'src/routes/mimir_chat_api.js',
  'src/routes/data.js',
  'src/routes/pm-duty.js',
  'public/assets/js/mimir_chat_app.js',
  'public/assets/js/mimir_stream_names.js',
  'public/assets/js/rp_review_modal.js',
  'migrations/V565__mimir_chat_files.sql'
)

$staging = 'tmp/_prod_push'
if (Test-Path $staging) { Remove-Item $staging -Recurse -Force }
New-Item -ItemType Directory -Path $staging | Out-Null

$n = 0
foreach ($rel in $list) {
  $src = Join-Path $PWD $rel
  if (-not (Test-Path $src)) { Write-Host "SKIP $rel"; continue }
  $dst = Join-Path $staging $rel
  $dir = Split-Path $dst -Parent
  if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  Copy-Item $src $dst -Force
  $n++
}
Write-Host "файлов: $n"

$tar = 'tmp/_prod_push.tar.gz'
if (Test-Path $tar) { Remove-Item $tar -Force }
tar -czf $tar -C $staging .
Write-Host "архив: $((Get-Item $tar).Length) байт"

scp -q -i "$HOME/.ssh/asgard_crm_deploy" -o BatchMode=yes -o ConnectTimeout=20 $tar root@92.242.61.184:/tmp/_prod_push.tar.gz
Write-Host "загружено"
