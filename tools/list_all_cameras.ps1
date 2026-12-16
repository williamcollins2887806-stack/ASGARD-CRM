# Все видеоустройства БЕЗ фильтра по VID — вдруг я смотрел камеру ноутбука.
# Показываем ВСЁ, что похоже на камеру, включая неопознанное и проблемное.

$ErrorActionPreference = 'Continue'

Write-Host ''
Write-Host '=== ВСЕ устройства класса Camera / Image ===' -ForegroundColor Cyan
Get-PnpDevice -PresentOnly -ErrorAction SilentlyContinue |
    Where-Object { $_.Class -in @('Camera', 'Image') } |
    ForEach-Object {
        $vidpid = if ($_.InstanceId -match 'VID_([0-9A-F]{4})&PID_([0-9A-F]{4})') {
            "$($matches[1]):$($matches[2])"
        } else { '—' }
        $mi = if ($_.InstanceId -match '&MI_([0-9A-Fa-f]+)') { "MI_$($matches[1])" } else { '—' }
        Write-Host ('  {0,-8} {1,-12} [{2,-8}] {3}' -f $_.Class, $vidpid, $mi, $_.FriendlyName)
    }

Write-Host ''
Write-Host '=== ВСЕ USB-устройства (все VID) ===' -ForegroundColor Cyan
Get-PnpDevice -PresentOnly -ErrorAction SilentlyContinue |
    Where-Object { $_.InstanceId -like 'USB\VID_*' } |
    ForEach-Object {
        $vidpid = if ($_.InstanceId -match 'VID_([0-9A-F]{4})&PID_([0-9A-F]{4})') {
            "$($matches[1]):$($matches[2])"
        } else { '—' }
        Write-Host ('  {0,-6} {1,-12} {2,-13} {3}' -f $_.Class, $vidpid, $_.Status, $_.FriendlyName)
    } | Sort-Object

Write-Host ''
Write-Host '=== Проблемные / неопознанные ===' -ForegroundColor Cyan
$bad = Get-PnpDevice -PresentOnly -ErrorAction SilentlyContinue | Where-Object { $_.Status -ne 'OK' }
if ($bad) {
    foreach ($b in $bad) {
        Write-Host ('  [{0}] {1}' -f $b.Status, $b.FriendlyName) -ForegroundColor Yellow
        Write-Host ('        {0}' -f $b.InstanceId)
    }
} else {
    Write-Host '  нет'
}

Write-Host ''
Write-Host '=== Контроллеры USB: есть ли 3.0 ===' -ForegroundColor Cyan
Get-PnpDevice -Class 'USB' -PresentOnly -ErrorAction SilentlyContinue |
    Where-Object { $_.FriendlyName -match 'Host Controller|xHCI|eXtensible' } |
    ForEach-Object { Write-Host ('  {0}' -f $_.FriendlyName) }
Write-Host ''
