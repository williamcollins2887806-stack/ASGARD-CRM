# Монитор USB: следит за появлением/исчезновением устройств камеры и аудио.
# Пока пользователь жмёт mute на пульте, следим, не переоткрывается ли
# аудиоинтерфейс (Class_01) или не переподключается ли само устройство.
#
# Запуск: powershell -ExecutionPolicy Bypass -File tools\watch_camera_usb.ps1

param(
    [int]$Seconds = 300,
    [int]$IntervalSec = 3
)

$ErrorActionPreference = 'SilentlyContinue'

function Snapshot {
    $items = @{}

    # Всё, что относится к камере по VID, и все аудиоустройства
    Get-PnpDevice -PresentOnly | ForEach-Object {
        $id = $_.InstanceId
        $relevant = ($id -like '*VID_3277*') -or ($_.Class -match 'Audio') -or
                    ($_.FriendlyName -match 'UVC|TrueConf|микрофон|Microphone')
        if ($relevant) {
            $items[$id] = @{
                Class = $_.Class
                Name  = $_.FriendlyName
                Status = $_.Status
            }
        }
    }
    return $items
}

Write-Host ''
Write-Host "Мониторинг USB запущен на $Seconds секунд (опрос каждые $IntervalSec с)." -ForegroundColor Cyan
Write-Host 'Жмите кнопку микрофона на пульте.' -ForegroundColor Cyan
Write-Host ''

$prev = Snapshot
$start = Get-Date
$tick = 0
$changes = 0

Write-Host ('Стартовый снимок: {0} устройств' -f $prev.Count)
foreach ($k in $prev.Keys | Sort-Object) {
    Write-Host ('  [{0,-13}] {1}' -f $prev[$k].Class, $prev[$k].Name)
}
Write-Host ''
Write-Host '--- наблюдение ---' -ForegroundColor Yellow

while (((Get-Date) - $start).TotalSeconds -lt $Seconds) {
    Start-Sleep -Seconds $IntervalSec
    $tick++
    $now = Snapshot
    $stamp = ((Get-Date) - $start).TotalSeconds

    # Появились
    foreach ($k in $now.Keys) {
        if (-not $prev.ContainsKey($k)) {
            $changes++
            $cls = $now[$k].Class
            $flag = if ($cls -match 'Audio') { '  <== АУДИО!' } else { '' }
            Write-Host ('[{0,6:N1}s] ПОЯВИЛОСЬ  [{1,-13}] {2}{3}' -f $stamp, $cls, $now[$k].Name, $flag) -ForegroundColor Green
        }
    }

    # Исчезли
    foreach ($k in $prev.Keys) {
        if (-not $now.ContainsKey($k)) {
            $changes++
            Write-Host ('[{0,6:N1}s] ИСЧЕЗЛО    [{1,-13}] {2}' -f $stamp, $prev[$k].Class, $prev[$k].Name) -ForegroundColor Yellow
        }
    }

    # Смена статуса
    foreach ($k in $now.Keys) {
        if ($prev.ContainsKey($k) -and $prev[$k].Status -ne $now[$k].Status) {
            $changes++
            Write-Host ('[{0,6:N1}s] СТАТУС     {1}: {2} -> {3}' -f $stamp, $now[$k].Name, $prev[$k].Status, $now[$k].Status) -ForegroundColor Magenta
        }
    }

    # Периодический отчёт (каждые 30 с), чтобы видеть, что монитор жив
    if ($tick % 10 -eq 0) {
        Write-Host ('[{0,6:N1}s] ... наблюдение идёт, изменений: {1}' -f $stamp, $changes) -ForegroundColor DarkGray
    }

    $prev = $now
}

Write-Host ''
Write-Host ('=== ИТОГ: изменений за {0} с: {1} ===' -f $Seconds, $changes) -ForegroundColor Cyan
Write-Host ''

if ($changes -eq 0) {
    Write-Host 'Ни одного изменения. Значит USB-интерфейсы камеры не меняются' -ForegroundColor Yellow
    Write-Host 'при нажатии mute: кнопка не переключает USB-конфигурацию.' -ForegroundColor Yellow
}
Write-Host ''
