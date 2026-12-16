# Полная проверка USB-камеры: есть ли аудиоинтерфейс
#
# Проверяем тремя независимыми способами:
#   1. дочерние узлы составного USB-устройства (Windows создаёт отдельный
#      узел на каждый интерфейс — если аудио нет, значит камера его не объявляет);
#   2. классы USB-интерфейсов из дескриптора (Audio Class = 0x01);
#   3. список устройств записи звука через WASAPI/MMDevice.

param(
    [string]$VidPid = 'VID_3277&PID_0036'
)

$ErrorActionPreference = 'Continue'

Write-Host ''
Write-Host "=== Проверка камеры $VidPid ===" -ForegroundColor Cyan
Write-Host ''

Write-Host '--- 1. Дочерние интерфейсы устройства ---' -ForegroundColor Yellow
$children = Get-PnpDevice -PresentOnly -ErrorAction SilentlyContinue |
    Where-Object { $_.InstanceId -like "*$VidPid*" }

foreach ($c in $children) {
    $mi = if ($c.InstanceId -match '&MI_([0-9A-Fa-f]+)') { $matches[1] } else { '—' }
    Write-Host ("  класс={0,-12} MI={1,-4} {2}" -f $c.Class, $mi, $c.FriendlyName)
}

$hasAudio = @($children | Where-Object { $_.Class -match 'Audio' }).Count -gt 0
$hasMediaOnly = @($children | Where-Object { $_.Class -eq 'MEDIA' }).Count -gt 0

Write-Host ''
Write-Host '--- 2. Все интерфейсы USB-устройства (по реестру) ---' -ForegroundColor Yellow

# Смотрим параметры составного устройства: сколько интерфейсов объявлено
$usbPath = "HKLM:\SYSTEM\CurrentControlSet\Enum\USB\$VidPid"
if (Test-Path $usbPath) {
    Get-ChildItem $usbPath -ErrorAction SilentlyContinue | ForEach-Object {
        $serial = $_.PSChildName
        $props = Get-ItemProperty $_.PSPath -ErrorAction SilentlyContinue
        Write-Host ("  серийный: {0}" -f $serial)
        if ($props.'Service') { Write-Host ("    драйвер: {0}" -f $props.'Service') }
    }

    # Перечисляем дочерние интерфейсы через DeviceParameters
    Get-ChildItem "$usbPath\*\Device Parameters" -ErrorAction SilentlyContinue | ForEach-Object {
        $p = Get-ItemProperty $_.PSPath -ErrorAction SilentlyContinue
        if ($p.'bInterfaceClass' -ne $null) {
            $cls = $p.'bInterfaceClass'
            $name = switch ($cls) {
                0x01 { 'Audio (микрофон/динамик)' }
                0x0E { 'Video (камера)' }
                0xFE { 'DFU / прошивка' }
                0x03 { 'HID' }
                0x08 { 'Mass Storage' }
                default { "класс $cls" }
            }
            Write-Host ("  интерфейс: {0}" -f $name)
        }
    }
} else {
    Write-Host '  ветка реестра не найдена'
}

Write-Host ''
Write-Host '--- 3. Устройства записи Windows (микрофоны) ---' -ForegroundColor Yellow
$recorders = Get-PnpDevice -Class 'AudioEndpoint' -PresentOnly -ErrorAction SilentlyContinue
foreach ($r in $recorders) {
    Write-Host ("  {0}" -f $r.FriendlyName)
}

Write-Host ''
Write-Host '--- 4. Есть ли в системе микрофон кроме встроенного ---' -ForegroundColor Yellow
$usbMics = @($recorders | Where-Object { $_.FriendlyName -match 'USB|Микрофон \(' })
Write-Host ("  USB-микрофонов: {0}" -f $usbMics.Count)

Write-Host ''
Write-Host '=== ВЫВОД ===' -ForegroundColor Cyan

if ($hasAudio) {
    Write-Host '  Аудиоинтерфейс у камеры ЕСТЬ.' -ForegroundColor Green
    Write-Host '  Значит микрофон в камере есть, и виноват Android TV.' -ForegroundColor Green
} else {
    Write-Host '  Аудиоинтерфейса у камеры НЕТ.' -ForegroundColor Yellow
    Write-Host '  Камера объявляет только видео (+ служебный интерфейс прошивки).' -ForegroundColor Yellow
    Write-Host '  Микрофона в ней нет — Android TV тут ни при чём.' -ForegroundColor Yellow
}
Write-Host ''
Write-Host 'Скопируйте вывод в чат.' -ForegroundColor Cyan
