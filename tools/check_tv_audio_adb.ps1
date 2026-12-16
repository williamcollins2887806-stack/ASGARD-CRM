# Диагностика микрофона на Android TV через ADB
#
# Требует: на телевизоре включена «Отладка по USB/сети», и adb видит устройство.
# Проверка: adb devices
#
# Запуск: powershell -ExecutionPolicy Bypass -File tools\check_tv_audio_adb.ps1

$ErrorActionPreference = 'Continue'
$adb = "C:\Android\sdk\platform-tools\adb.exe"

if (-not (Test-Path $adb)) {
    Write-Host "adb не найден: $adb" -ForegroundColor Red
    exit 1
}

Write-Host '=== Подключённые устройства ===' -ForegroundColor Cyan
& $adb devices -l

$devices = & $adb devices | Select-String -Pattern '\tdevice$'
if (-not $devices) {
    Write-Host ''
    Write-Host 'Телевизор не подключён.' -ForegroundColor Yellow
    Write-Host 'Нужно: Настройки -> О телевизоре -> Сборка (7 раз) -> Для разработчиков' -ForegroundColor Yellow
    Write-Host '        -> Отладка по USB -> включить, затем подключить кабель USB.' -ForegroundColor Yellow
    Read-Host 'Enter для закрытия'
    exit 1
}

Write-Host ''
Write-Host '=== 1. Модель и версия Android ===' -ForegroundColor Cyan
& $adb shell getprop ro.product.model
& $adb shell getprop ro.build.version.release
& $adb shell getprop ro.product.manufacturer

Write-Host ''
Write-Host '=== 2. Аудиоустройства: входы (микрофоны) ===' -ForegroundColor Cyan
& $adb shell "dumpsys media.audio_flinger | grep -i -A3 'input' | head -40"

Write-Host ''
Write-Host '=== 3. USB-устройства (камера видна?) ===' -ForegroundColor Cyan
& $adb shell "lsusb 2>/dev/null || cat /sys/kernel/debug/usb/devices 2>/dev/null | grep -E 'Vendor|Product|Driver' | head -20"

Write-Host ''
Write-Host '=== 4. Захват аудио: кто держит микрофон ===' -ForegroundColor Cyan
& $adb shell "dumpsys audio | grep -i -E 'recording|microphone|input' | head -25"

Write-Host ''
Write-Host '=== 5. Разрешения приложения Тинг ===' -ForegroundColor Cyan
& $adb shell "dumpsys package com.asgard.ting | grep -A2 -i 'RECORD_AUDIO'"

Write-Host ''
Write-Host '=== 6. Список аудиовходов через media ===' -ForegroundColor Cyan
& $adb shell "dumpsys media.audio_policy | grep -i -E 'input|mic|source' | head -30"

Write-Host ''
Write-Host 'Готово. Скопируйте весь вывод в чат.' -ForegroundColor Cyan
Read-Host 'Enter для закрытия'
