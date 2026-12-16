# Проверка TrueConf-камеры на ноутбуке
#
# Зачем: понять, есть ли у камеры микрофон и как Windows её видит.
# Это отделяет «проблема в железе» от «проблема в Android TV».
#
# Запуск: правой кнопкой по файлу -> «Выполнить с помощью PowerShell»
#         либо: powershell -ExecutionPolicy Bypass -File tools\check_camera_on_laptop.ps1

$ErrorActionPreference = 'Continue'
Write-Host ''
Write-Host '=== 1. Камеры и аудиоустройства ===' -ForegroundColor Cyan

Get-PnpDevice -PresentOnly -ErrorAction SilentlyContinue |
    Where-Object { $_.Status -eq 'OK' -and $_.Class -in @('Camera', 'AudioEndpoint', 'MEDIA') } |
    Select-Object Class, @{n = 'Устройство'; e = { $_.FriendlyName } } |
    Sort-Object Class, 'Устройство' |
    Format-Table -AutoSize -Wrap

Write-Host '=== 2. Что подключено по USB прямо сейчас ===' -ForegroundColor Cyan
Get-PnpDevice -PresentOnly -ErrorAction SilentlyContinue |
    Where-Object { $_.InstanceId -like 'USB\*' -and $_.Status -eq 'OK' } |
    Select-Object Class, @{n = 'Устройство'; e = { $_.FriendlyName } } |
    Format-Table -AutoSize -Wrap

Write-Host ''
Write-Host '=== 4. Итог ===' -ForegroundColor Cyan

$hasCam = @(Get-PnpDevice -PresentOnly -ErrorAction SilentlyContinue | Where-Object {
    $_.Status -eq 'OK' -and $_.Class -eq 'Camera'
}).Count

$micNames = @(Get-PnpDevice -PresentOnly -ErrorAction SilentlyContinue | Where-Object {
    $_.Status -eq 'OK' -and ($_.Class -eq 'AudioEndpoint' -or $_.Class -eq 'MEDIA') -and
    $_.FriendlyName -match 'микрофон|microphone|microphone array|USB Audio'
})

Write-Host ("  камер:            {0}" -f $hasCam)
Write-Host ("  устройств с микрофоном: {0}" -f $micNames.Count)
foreach ($m in $micNames) { Write-Host ("    - {0}" -f $m.FriendlyName) }
Write-Host ''

if ($hasMic -gt 0) {
    Write-Host '  ВЫВОД: микрофон есть. Если на ТВ его не слышно —' -ForegroundColor Green
    Write-Host '         проблема в Android TV, а не в камере.' -ForegroundColor Green
} else {
    Write-Host '  ВЫВОД: микрофон не обнаружен.' -ForegroundColor Yellow
    Write-Host '         Либо его нет в этой модели, либо камера не подключена.' -ForegroundColor Yellow
}

Write-Host ''
Write-Host 'Скопируйте этот вывод в чат.' -ForegroundColor Cyan
Write-Host ''
Read-Host 'Нажмите Enter для закрытия'
