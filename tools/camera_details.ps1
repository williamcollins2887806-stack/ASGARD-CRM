# Полные сведения о камере: производитель, продукт, серийник, интерфейсы
# Запуск: powershell -ExecutionPolicy Bypass -File tools\camera_details.ps1

$ErrorActionPreference = 'Continue'

$targets = Get-PnpDevice -PresentOnly -ErrorAction SilentlyContinue |
    Where-Object { $_.InstanceId -like '*VID_3277*' -or $_.FriendlyName -match 'UVC|TrueConf|USB2.0' }

Write-Host ''
Write-Host '=== Полные свойства устройства ===' -ForegroundColor Cyan

foreach ($d in $targets) {
    Write-Host ''
    Write-Host ("--- {0} ---" -f $d.FriendlyName) -ForegroundColor Yellow
    Write-Host ("    InstanceId : {0}" -f $d.InstanceId)
    Write-Host ("    Class      : {0}" -f $d.Class)

    # Ключи реестра с описанием
    $inst = $d.InstanceId
    $regPath = "HKLM:\SYSTEM\CurrentControlSet\Enum\$inst"
    if (Test-Path $regPath) {
        $p = Get-ItemProperty $regPath -ErrorAction SilentlyContinue
        foreach ($k in @('DeviceDesc', 'Manufacturer', 'FriendlyName', 'Mfg', 'Service', 'ContainerID')) {
            $v = $p.$k
            if ($v) {
                # DeviceDesc хранится как "@usbhub.inf,%...%;TrueConf" — берём хвост
                if ($v -like '*;*') { $v = ($v -split ';')[-1] }
                Write-Host ("    {0,-13}: {1}" -f $k, $v)
            }
        }
    }

    # Аппаратные ID
    $hw = (Get-PnpDeviceProperty -InstanceId $inst -KeyName 'DEVPKEY_Device_HardwareIds' -ErrorAction SilentlyContinue).Data
    if ($hw) {
        Write-Host '    HardwareIds:'
        foreach ($h in $hw) { Write-Host ("      {0}" -f $h) }
    }

    # Совместимые ID — показывают классы интерфейсов
    $compat = (Get-PnpDeviceProperty -InstanceId $inst -KeyName 'DEVPKEY_Device_CompatibleIds' -ErrorAction SilentlyContinue).Data
    if ($compat) {
        Write-Host '    CompatibleIds:'
        foreach ($c in $compat) { Write-Host ("      {0}" -f $c) }
    }
}

Write-Host ''
Write-Host '=== Классы звука среди устройств (проверка аудиоинтерфейса) ===' -ForegroundColor Cyan
$audioFromUsb = Get-PnpDevice -PresentOnly -ErrorAction SilentlyContinue |
    Where-Object { $_.Class -match 'Audio' -and $_.InstanceId -like 'USB\*' }
if ($audioFromUsb) {
    foreach ($a in $audioFromUsb) { Write-Host ("  {0}  [{1}]" -f $a.FriendlyName, $a.InstanceId) }
} else {
    Write-Host '  USB-аудиоустройств НЕТ' -ForegroundColor Yellow
}

Write-Host ''
