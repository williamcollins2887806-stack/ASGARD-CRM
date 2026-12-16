# Разбор камеры 2E7E:0877 — вторая камера, у которой есть MEDIA-интерфейс.
# Если у неё есть аудио, значит именно она — TrueConf V40.

param([string]$Vid = '2E7E', [string]$Product = '0877')

$ErrorActionPreference = 'Continue'

Write-Host ''
Write-Host ("=== Камера ${Vid}:${Product} ===") -ForegroundColor Cyan

Get-PnpDevice -PresentOnly -ErrorAction SilentlyContinue |
    Where-Object { $_.InstanceId -like "*VID_$Vid&PID_$Product*" } |
    ForEach-Object {
        $mi = if ($_.InstanceId -match '&MI_([0-9A-Fa-f]+)') { "MI_$($matches[1])" } else { 'root' }

        # Класс USB-интерфейса из CompatibleIds
        $compat = (Get-PnpDeviceProperty -InstanceId $_.InstanceId `
                -KeyName 'DEVPKEY_Device_CompatibleIds' -ErrorAction SilentlyContinue).Data
        $cls = '—'
        if ($compat) {
            foreach ($c in $compat) {
                if ($c -match 'USB\\Class_([0-9a-f]{2})') {
                    $n = [Convert]::ToInt32($matches[1], 16)
                    $cls = switch ($n) {
                        0x01 { '01=AUDIO' }
                        0x0E { '0e=VIDEO' }
                        0x03 { '03=HID' }
                        0xFE { 'fe=DFU' }
                        default { ('{0:x2}' -f $n) }
                    }
                    break
                }
            }
        }

        Write-Host ('  {0,-6} {1,-9} {2,-10} {3}' -f $mi, $_.Class, $cls, $_.FriendlyName)
    }

Write-Host ''
Write-Host '=== Есть ли аудиоустройства у этой камеры ===' -ForegroundColor Cyan
$audio = @(Get-PnpDevice -PresentOnly -ErrorAction SilentlyContinue |
    Where-Object { $_.InstanceId -like "*VID_$Vid*" -and $_.Class -match 'Audio|MEDIA' })

if ($audio) {
    Write-Host '  ДА:' -ForegroundColor Green
    foreach ($a in $audio) {
        Write-Host ('    [{0}] {1}' -f $a.Class, $a.FriendlyName)
        Write-Host ('           {0}' -f $a.InstanceId)
    }
} else {
    Write-Host '  нет' -ForegroundColor Yellow
}

Write-Host ''
Write-Host '=== Устройства записи звука в системе ===' -ForegroundColor Cyan
Get-PnpDevice -Class 'AudioEndpoint' -PresentOnly -ErrorAction SilentlyContinue |
    ForEach-Object { Write-Host ('  {0}' -f $_.FriendlyName) }

Write-Host ''
Write-Host '=== Сбойное USB-устройство ===' -ForegroundColor Yellow
Get-PnpDevice -PresentOnly -ErrorAction SilentlyContinue |
    Where-Object { $_.Status -ne 'OK' } |
    ForEach-Object {
        Write-Host ('  [{0}] {1}' -f $_.Status, $_.FriendlyName)
        Write-Host ('      {0}' -f $_.InstanceId)
        $prob = (Get-PnpDeviceProperty -InstanceId $_.InstanceId `
                -KeyName 'DEVPKEY_Device_ProblemCode' -ErrorAction SilentlyContinue).Data
        if ($prob) { Write-Host ('      код проблемы: {0}' -f $prob) }
    }
Write-Host ''
