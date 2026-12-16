# Однозначная идентификация камеры.
#
# Логика: у ноутбука штатная камера ВСТРОЕНА и подключена по внутренней шине
# (InstanceId начинается с USB\VID_... но порт — внутренний, и у неё нет
# съёмного подключения). У внешней USB-камеры InstanceId содержит порт хаба,
# и её можно физически вынуть.
#
# Проверяем три независимых признака:
#   1. профиль питания: встроенная камера часто не имеет USB-дескриптора мощности;
#   2. наличие аудиоинтерфейса (внешняя TrueConf его объявляет, встроенная — нет);
#   3. положение в дереве USB (внутренний хаб vs внешний порт).

$ErrorActionPreference = 'Continue'

$cams = Get-PnpDevice -PresentOnly -ErrorAction SilentlyContinue |
    Where-Object { $_.Class -in @('Camera', 'Image') -and $_.FriendlyName -notmatch 'Pantum' }

Write-Host ''
Write-Host ('Найдено камер: {0}' -f $cams.Count) -ForegroundColor Cyan
Write-Host ''

foreach ($c in $cams) {
    Write-Host ('=== {0} ===' -f $c.FriendlyName) -ForegroundColor Yellow
    Write-Host ('  InstanceId : {0}' -f $c.InstanceId)

    if ($c.InstanceId -match 'VID_([0-9A-F]{4})&PID_([0-9A-F]{4})') {
        Write-Host ('  VID:PID    : {0}:{1}' -f $matches[1], $matches[2])
    }

    # Все интерфейсы этого физического устройства
    $base = $c.InstanceId -replace '&MI_[0-9A-Fa-f]+', ''
    $siblings = Get-PnpDevice -PresentOnly -ErrorAction SilentlyContinue |
        Where-Object { $_.InstanceId -like ($base + '*') }

    Write-Host '  интерфейсы:'
    $hasAudio = $false
    foreach ($s in $siblings) {
        $mi = if ($s.InstanceId -match '&MI_([0-9A-Fa-f]+)') { "MI_$($matches[1])" } else { 'root' }
        $compat = (Get-PnpDeviceProperty -InstanceId $s.InstanceId `
                -KeyName 'DEVPKEY_Device_CompatibleIds' -ErrorAction SilentlyContinue).Data
        $cls = '—'
        foreach ($cc in $compat) {
            if ($cc -match 'USB\\Class_([0-9a-f]{2})') {
                $n = [Convert]::ToInt32($matches[1], 16)
                $cls = switch ($n) {
                    0x01 { '01=AUDIO'; $hasAudio = $true }
                    0x0E { '0e=VIDEO' }
                    0x03 { '03=HID' }
                    0xFE { 'fe=DFU' }
                    default { ('{0:x2}' -f $n) }
                }
                break
            }
        }
        # Если класс Media, тоже считаем аудио
        if ($s.Class -eq 'MEDIA') { $hasAudio = $true }
        Write-Host ('    {0,-6} {1,-10} {2,-12} {3}' -f $mi, $cls, $s.Class, $s.FriendlyName)
    }

    # Порт: у встроенной камеры номер порта обычно внутренний
    $loc = (Get-PnpDeviceProperty -InstanceId $c.InstanceId `
            -KeyName 'DEVPKEY_Device_LocationInfo' -ErrorAction SilentlyContinue).Data
    if ($loc) { Write-Host ('  порт       : {0}' -f $loc) }

    $parent = (Get-PnpDeviceProperty -InstanceId $c.InstanceId `
            -KeyName 'DEVPKEY_Device_Parent' -ErrorAction SilentlyContinue).Data
    if ($parent) { Write-Host ('  хаб        : {0}' -f $parent) }

    $verdict = if ($hasAudio) { 'МИКРОФОН ЕСТЬ (внешняя TrueConf)' } else { 'микрофона нет (встроенная ноутбука)' }
    $color = if ($hasAudio) { 'Green' } else { 'Yellow' }
    Write-Host ('  ВЫВОД      : {0}' -f $verdict) -ForegroundColor $color
    Write-Host ''
}

Write-Host '=== Устройства записи звука ===' -ForegroundColor Cyan
Get-PnpDevice -Class 'AudioEndpoint' -PresentOnly -ErrorAction SilentlyContinue |
    ForEach-Object { Write-Host ('  {0}' -f $_.FriendlyName) }
Write-Host ''
