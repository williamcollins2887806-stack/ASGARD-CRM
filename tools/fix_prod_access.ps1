# Отключение Outline и AdGuard VPN, чтобы освободить маршрут до прода.
# VanyaVPN НЕ трогаем — он остаётся рабочим.
# Запускается с правами администратора (UAC).

$ErrorActionPreference = 'Continue'
$log = @()

function Say($msg) {
  Write-Host $msg
  $script:log += $msg
}

Say '=== 1. Останавливаю службы Outline и AdGuard ==='
foreach ($svc in @('OutlineService', 'Adguard VPN Service')) {
  $s = Get-Service -Name $svc -ErrorAction SilentlyContinue
  if (-not $s) { Say "  $svc — не найдена"; continue }
  if ($s.Status -ne 'Running') { Say "  $svc — уже остановлена"; continue }
  try {
    Stop-Service -Name $svc -Force -ErrorAction Stop
    Start-Sleep -Milliseconds 800
    $now = (Get-Service -Name $svc).Status
    Say "  $svc — остановлена (статус: $now)"
  } catch {
    Say "  $svc — ОШИБКА: $($_.Exception.Message)"
  }
}

Say ''
Say '=== 2. Закрываю процессы Outline и AdGuard ==='
$killNames = @('Outline', 'AdGuardVpn', 'AdGuardVpnSvc', 'AdguardVPN')
foreach ($p in Get-Process -ErrorAction SilentlyContinue) {
  if ($killNames -contains $p.ProcessName) {
    try {
      Stop-Process -Id $p.Id -Force -ErrorAction Stop
      Say "  закрыт $($p.ProcessName) (pid $($p.Id))"
    } catch {
      Say "  не удалось закрыть $($p.ProcessName) (pid $($p.Id))"
    }
  }
}

Say ''
Say '=== 3. Убираю перехватывающие маршруты ==='
# Outline ставит 0.0.0.0/1 и 128.0.0.0/1 — вдвоём они перекрывают весь интернет.
foreach ($pair in @(@('0.0.0.0', '128.0.0.0'), @('128.0.0.0', '128.0.0.0'))) {
  $net = $pair[0]
  $mask = $pair[1]
  $route = Get-NetRoute -DestinationPrefix "$net/1" -ErrorAction SilentlyContinue
  if (-not $route) { Say "  $net/1 — уже нет"; continue }
  try {
    Remove-NetRoute -DestinationPrefix "$net/1" -Confirm:$false -ErrorAction Stop
    Say "  удалён маршрут $net/1"
  } catch {
    Say "  $net/1 — ОШИБКА: $($_.Exception.Message)"
  }
}

Say ''
Say '=== 4. Проверяю результат ==='
$left = Get-NetRoute -DestinationPrefix '0.0.0.0/1', '128.0.0.0/1' -ErrorAction SilentlyContinue
if ($left) {
  Say '  ОСТАЛИСЬ маршруты:'
  $left | ForEach-Object { Say "    $($_.DestinationPrefix) → $($_.InterfaceAlias)" }
} else {
  Say '  перехватывающих маршрутов нет'
}

$def = Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | Sort-Object RouteMetric | Select-Object -First 1
if ($def) { Say "  маршрут по умолчанию: $($def.InterfaceAlias) → $($def.NextHop)" }

Say ''
Say '=== 5. Проверка доступа к сайту ==='
try {
  $r = Invoke-WebRequest -Uri 'https://asgard-crm.ru/api/health' -UseBasicParsing -TimeoutSec 15 -SkipCertificateCheck -ErrorAction Stop
  Say "  https://asgard-crm.ru/api/health → $($r.StatusCode)"
  if ($r.StatusCode -eq 200) { Say '  ДОСТУП ЕСТЬ — открывайте сайт' }
} catch {
  Say "  проверка не прошла: $($_.Exception.Message)"
  Say '  попробуйте открыть https://asgard-crm.ru/ в браузере'
}

Say ''
Say 'VanyaVPN не тронут.'
