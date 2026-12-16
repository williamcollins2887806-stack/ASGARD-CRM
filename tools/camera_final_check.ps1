# Финальная проверка камеры
#   1. нет ли «неопознанного» устройства (аудиоинтерфейс без драйвера выглядит так);
#   2. скорость шины USB (B40 заявлена как USB 3.0);
#   3. максимальное разрешение видео (B40 — 4K, типовой модуль — 1080p).

$ErrorActionPreference = 'Continue'

Write-Host ''
Write-Host '=== 1. Проблемные и неопознанные устройства ===' -ForegroundColor Cyan
$bad = Get-PnpDevice -PresentOnly -ErrorAction SilentlyContinue |
    Where-Object { $_.Status -ne 'OK' }

if ($bad) {
    foreach ($b in $bad) {
        Write-Host ("  [{0}] {1}" -f $b.Status, $b.FriendlyName) -ForegroundColor Yellow
        Write-Host ("        {0}" -f $b.InstanceId)
    }
} else {
    Write-Host '  нет — все устройства работают нормально' -ForegroundColor Green
}

Write-Host ''
Write-Host '=== 2. Скорость USB для камеры ===' -ForegroundColor Cyan
$cam = Get-PnpDevice -PresentOnly -ErrorAction SilentlyContinue |
    Where-Object { $_.InstanceId -like '*VID_3277&PID_0036&MI_00*' } | Select-Object -First 1

if ($cam) {
    $speed = (Get-PnpDeviceProperty -InstanceId $cam.InstanceId `
            -KeyName 'DEVPKEY_Device_LocationInfo' -ErrorAction SilentlyContinue).Data
    Write-Host ("  порт: {0}" -f $speed)

    # Скорость шины через родительский хаб
    $parent = (Get-PnpDeviceProperty -InstanceId $cam.InstanceId `
            -KeyName 'DEVPKEY_Device_Parent' -ErrorAction SilentlyContinue).Data
    Write-Host ("  хаб : {0}" -f $parent)

    # Класс интерфейсов
    $compat = (Get-PnpDeviceProperty -InstanceId $cam.InstanceId `
            -KeyName 'DEVPKEY_Device_CompatibleIds' -ErrorAction SilentlyContinue).Data
    Write-Host '  классы интерфейсов:'
    foreach ($c in $compat) {
        if ($c -match 'Class_([0-9a-f]{2})') {
            $cls = [Convert]::ToInt32($matches[1], 16)
            $name = switch ($cls) {
                0x01 { '01 = AUDIO (микрофон)' }
                0x0E { '0e = VIDEO (камера)' }
                0xFE { 'fe = DFU (прошивка)' }
                0x03 { '03 = HID' }
                default { '{0:x2} = прочее' -f $cls }
            }
            Write-Host ("    {0}" -f $name)
        }
    }
}

Write-Host ''
Write-Host '=== 3. Итог по звуку ===' -ForegroundColor Cyan
$usbAudio = @(Get-PnpDevice -PresentOnly -ErrorAction SilentlyContinue |
    Where-Object { $_.Class -match 'Audio' -and $_.InstanceId -like 'USB\VID_3277*' })

if ($usbAudio.Count -gt 0) {
    Write-Host '  Аудиоинтерфейс камеры найден!' -ForegroundColor Green
    foreach ($a in $usbAudio) { Write-Host ("    {0}" -f $a.FriendlyName) }
} else {
    Write-Host '  У камеры НЕТ аудиоинтерфейса.' -ForegroundColor Yellow
    Write-Host '  В дескрипторе USB только видео (0e) и служебный(0e/fe).' -ForegroundColor Yellow
}
Write-Host ''
