# К какой камере привязан "Микрофон (HD Camera)" — решающая проверка.
# Прослеживаем цепочку: AudioEndpoint -> AudioDevice (MMDEVAPI) -> USB-родитель.

$ErrorActionPreference = 'Continue'

Write-Host ''
Write-Host '=== 1. Все устройства записи и их USB-родители ===' -ForegroundColor Cyan

$recorders = Get-PnpDevice -Class 'AudioEndpoint' -PresentOnly -ErrorAction SilentlyContinue |
    Where-Object { $_.FriendlyName -match 'Микрофон|Microphone|Набор микрофонов' }

foreach ($r in $recorders) {
    Write-Host ('--- {0} ---' -f $r.FriendlyName)
    Write-Host ('    {0}' -f $r.InstanceId)

    # Поднимаемся по дереву устройств до USB
    $inst = $r.InstanceId
    $depth = 0
    while ($inst -and $depth -lt 6) {
        $parent = (Get-PnpDeviceProperty -InstanceId $inst `
                -KeyName 'DEVPKEY_Device_Parent' -ErrorAction SilentlyContinue).Data
        if (-not $parent) { break }
        $inst = $parent
        $depth++

        if ($inst -match 'VID_([0-9A-F]{4})&PID_([0-9A-F]{4})') {
            Write-Host ('    -> {0}  (VID:PID {1}:{2})' -f $inst, $matches[1], $matches[2])
        } else {
            Write-Host ('    -> {0}' -f $inst)
        }
    }
    Write-Host ''
}

Write-Host '=== 2. Аудиоинтерфейсы USB-камер (Class_01) ===' -ForegroundColor Cyan

foreach ($vidpid in @('VID_2E7E&PID_0877', 'VID_3277&PID_0036')) {
    Write-Host ('--- {0} ---' -f $vidpid)
    $nodes = Get-PnpDevice -PresentOnly -ErrorAction SilentlyContinue |
        Where-Object { $_.InstanceId -like "*$vidpid*" }

    $hasAudio = $false
    foreach ($n in $nodes) {
        $compat = (Get-PnpDeviceProperty -InstanceId $n.InstanceId `
                -KeyName 'DEVPKEY_Device_CompatibleIds' -ErrorAction SilentlyContinue).Data
        $isAudio = $false
        foreach ($c in $compat) {
            if ($c -match 'Class_01') { $isAudio = $true }
        }
        if ($n.Class -eq 'MEDIA' -or $n.Class -match 'Audio') { $isAudio = $true }
        if ($isAudio) { $hasAudio = $true }

        $mi = if ($n.InstanceId -match '&MI_([0-9A-Fa-f]+)') { "MI_$($matches[1])" } else { 'root' }
        $mark = if ($isAudio) { '  <== АУДИО' } else { '' }
        Write-Host ('    {0,-6} {1,-8} {2}{3}' -f $mi, $n.Class, $n.FriendlyName, $mark)
    }

    $verdict = if ($hasAudio) { 'ЕСТЬ МИКРОФОН' } else { 'без микрофона' }
    $color = if ($hasAudio) { 'Green' } else { 'Yellow' }
    Write-Host ('    ИТОГ: {0}' -f $verdict) -ForegroundColor $color
    Write-Host ''
}
