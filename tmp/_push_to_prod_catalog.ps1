$ErrorActionPreference = 'Stop'
$list = @(
  'src/services/mimir-crm-catalog.gen.js',
  'src/services/mimir-crm-manifest.js',
  'src/services/mimir-crm-harness.js',
  'src/services/mimir-agent-tools.js',
  'src/services/mimir-chat.js',
  'src/services/mimir-tools-registry.js',
  'public/assets/js/mimir_stream_names.js',
  'public/index.html',
  'public/sw.js',
  'public/h/index.html',
  'public/h/sw.js',
  'public/ting/index.html',
  'public/ting-tv/index.html',
  'tools/gen_mimir_manifest.js'
)

$staging = 'tmp/_prod_push_catalog'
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

$tar = 'tmp/_prod_push_catalog.tar.gz'
if (Test-Path $tar) { Remove-Item $tar -Force }
tar -czf $tar -C $staging .
Write-Host "архив: $((Get-Item $tar).Length) байт"

scp -q -i "$HOME/.ssh/asgard_crm_deploy" -o BatchMode=yes -o ConnectTimeout=20 $tar root@92.242.61.184:/tmp/_prod_push_catalog.tar.gz
Write-Host "загружено"
