$ErrorActionPreference = 'Stop'
$list = Get-Content tmp/_my_files.txt | Where-Object { $_ -and -not $_.StartsWith('#') }
$remote = 'root@92.242.61.184'
$key = "$HOME/.ssh/asgard_crm_deploy"
$dest = '/var/www/asgard-clone'

# Собираем архив (tar) — scp одиночными файлами рвётся.
$staging = 'tmp/_clone_push'
if (Test-Path $staging) { Remove-Item $staging -Recurse -Force }
New-Item -ItemType Directory -Path $staging | Out-Null

$copied = 0
foreach ($rel in $list) {
  $src = Join-Path $PWD $rel
  if (-not (Test-Path $src)) { Write-Host "SKIP (нет файла): $rel"; continue }
  $dst = Join-Path $staging $rel
  $dir = Split-Path $dst -Parent
  if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  Copy-Item $src $dst -Force
  $copied++
}
Write-Host "собрано файлов: $copied"

$tar = 'tmp/_clone_push.tar.gz'
if (Test-Path $tar) { Remove-Item $tar -Force }
tar -czf $tar -C $staging .
Write-Host "архив: $((Get-Item $tar).Length) байт"

scp -i $key -o BatchMode=yes -o ConnectTimeout=20 $tar "${remote}:/tmp/_clone_push.tar.gz"
Write-Host "загружено"
