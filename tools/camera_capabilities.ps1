# Какие разрешения и форматы поддерживает камера.
# B40 заявлена как 4K (3840x2160). Типовой модуль — 1080p.
# Если максимум 1080p — это не B40/V40, а другой модуль.

$ErrorActionPreference = 'Continue'

Write-Host ''
Write-Host '=== Видеовозможности камеры (через реестр UVC) ===' -ForegroundColor Cyan

$cam = Get-PnpDevice -PresentOnly -ErrorAction SilentlyContinue |
    Where-Object { $_.InstanceId -like '*VID_3277&PID_0036&MI_00*' } | Select-Object -First 1

if (-not $cam) {
    Write-Host 'камера не найдена'
    exit 1
}

$inst = $cam.InstanceId
Write-Host ("устройство: {0}" -f $cam.FriendlyName)

# UVC-камера хранит список форматов в Device Parameters
$paths = @(
    "HKLM:\SYSTEM\CurrentControlSet\Enum\$inst\Device Parameters",
    "HKLM:\SYSTEM\CurrentControlSet\Control\DeviceClasses\{e5323777-f976-4f5b-9b55-b94699c46e44}\*"
)

foreach ($p in $paths) {
    if (Test-Path $p) {
        Write-Host ("  найдено: {0}" -f $p)
    }
}

Write-Host ''
Write-Host '=== Пробуем получить кадр и его размеры ===' -ForegroundColor Cyan

# Через Windows.Media.Capture API мы не полезем (нужен WinRT),
# но можно узнать поддерживаемые режимы из дескриптора UVC:
# они лежат в свойствах узла.
$props = @(
    'DEVPKEY_Device_DriverVersion',
    'DEVPKEY_Device_DriverDate',
    'DEVPKEY_Device_DriverProvider',
    'DEVPKEY_Device_BusReportedDeviceDesc',
    'DEVPKEY_Device_Model',
    'DEVPKEY_Device_Manufacturer'
)

foreach ($k in $props) {
    $v = (Get-PnpDeviceProperty -InstanceId $inst -KeyName $k -ErrorAction SilentlyContinue).Data
    if ($v) {
        $short = $k -replace 'DEVPKEY_Device_', ''
        Write-Host ("  {0,-22}: {1}" -f $short, $v)
    }
}

Write-Host ''
Write-Host '=== Строка идентификации USB (дескриптор продукта) ===' -ForegroundColor Cyan
$usb = "HKLM:\SYSTEM\CurrentControlSet\Enum\USB\VID_3277&PID_0036"
if (Test-Path $usb) {
    Get-ChildItem $usb -ErrorAction SilentlyContinue | ForEach-Object {
        $pp = Get-ItemProperty $_.PSPath -ErrorAction SilentlyContinue
        foreach ($f in @('DeviceDesc', 'Mfg', 'iProduct', 'iManufacturer')) {
            $val = $pp.$f
            if ($val) {
                if ($val -like '*;*') { $val = ($val -split ';')[-1] }
                Write-Host ("  {0,-14}: {1}" -f $f, $val)
            }
        }
        # Порт и скорость
        $dp = Join-Path $_.PSPath 'Device Parameters'
        if (Test-Path $dp) {
            $params = Get-ItemProperty $dp -ErrorAction SilentlyContinue
            if ($params) {
                $params.PSObject.Properties |
                    Where-Object { $_.Name -match 'Speed|Version|MaxPower|Port' } |
                    ForEach-Object { Write-Host ("  {0,-14}: {1}" -f $_.Name, $_.Value) }
            }
        }
    }
}

Write-Host ''
Write-Host '=== Класс устройства по USB (bDeviceClass) ===' -ForegroundColor Cyan
if (Test-Path $usb) {
    Get-ChildItem $usb -ErrorAction SilentlyContinue | ForEach-Object {
        $dp = Join-Path $_.PSPath 'Device Parameters'
        if (Test-Path $dp) {
            $p = Get-ItemProperty $dp -ErrorAction SilentlyContinue
            foreach ($f in @('bDeviceClass', 'bDeviceSubClass', 'bDeviceProtocol', 'bNumInterfaces', 'bNumConfigurations')) {
                if ($p.$f -ne $null) { Write-Host ("  {0,-20}: {1}" -f $f, $p.$f) }
            }
        }
    }
}
Write-Host ''
