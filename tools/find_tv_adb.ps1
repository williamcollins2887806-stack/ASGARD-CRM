# Поиск телевизора в сети и подключение по ADB
#
# Находит устройства с открытым портом 5555 (ADB по сети) в подсети ноутбука.
# Требует: на ТВ включена «Отладка по USB»/«Отладка по сети».
#
# Запуск: powershell -ExecutionPolicy Bypass -File tools\find_tv_adb.ps1

param(
    [string]$Subnet = '',
    [int]$TimeoutMs = 400
)

$ErrorActionPreference = 'SilentlyContinue'
$adb = 'C:\Android\sdk\platform-tools\adb.exe'

if (-not (Test-Path $adb)) {
    Write-Host "adb не найден: $adb" -ForegroundColor Red
    exit 1
}

# Определяем подсеть по активному Wi-Fi/Ethernet адресу
if (-not $Subnet) {
    $ip = Get-NetIPAddress -AddressFamily IPv4 |
        Where-Object { $_.IPAddress -notmatch '^127\.' -and $_.IPAddress -notmatch '^169\.' } |
        Select-Object -First 1 -ExpandProperty IPAddress
    if (-not $ip) { Write-Host 'не определил IP ноутбука' -ForegroundColor Red; exit 1 }
    $parts = $ip.Split('.')
    $Subnet = "$($parts[0]).$($parts[1]).$($parts[2])"
    Write-Host ("IP ноутбука: {0}" -f $ip)
}

Write-Host ("Сканирую подсеть {0}.1-254 на порт 5555..." -f $Subnet) -ForegroundColor Cyan
Write-Host ''

$found = @()
$jobs = @()

# Сканируем параллельно: 254 адреса, но коротким таймаутом
1..254 | ForEach-Object {
    $target = "$Subnet.$_"
    $jobs += @{
        IP = $target
        Task = (New-Object System.Net.Sockets.TcpClient)
    }
}

# Простой параллельный скан через Runspace был бы тяжелее — делаем пачками по 64
for ($base = 1; $base -le 254; $base += 64) {
    $tasks = @()
    for ($i = $base; $i -lt [Math]::Min($base + 64, 255); $i++) {
        $target = "$Subnet.$i"
        $client = New-Object System.Net.Sockets.TcpClient
        $tasks += @{ IP = $target; Client = $client; Task = $client.ConnectAsync($target, 5555) }
    }

    foreach ($t in $tasks) {
        if ($t.Task.Wait($TimeoutMs)) {
            if ($t.Client.Connected) {
                Write-Host ("  найден порт 5555: {0}" -f $t.IP) -ForegroundColor Green
                $found += $t.IP
            }
        }
        $t.Client.Close()
    }
}

Write-Host ''
if (-not $found) {
    Write-Host 'Телевизор с открытым ADB не найден.' -ForegroundColor Yellow
    Write-Host ''
    Write-Host 'Что нужно на телевизоре:' -ForegroundColor Cyan
    Write-Host '  1. Настройки -> О телевизоре -> Сборка (нажать 7 раз)'
    Write-Host '  2. Настройки -> Для разработчиков -> Отладка по USB -> включить'
    Write-Host '  3. Там же: «Отладка по сети» или подключить USB-кабель к ноутбуку'
    exit 1
}

foreach ($ip in $found) {
    Write-Host ("Подключаюсь к {0}:5555 ..." -f $ip) -ForegroundColor Cyan
    $out = & $adb connect "$ip`:5555" 2>&1
    Write-Host ("  {0}" -f $out)
}

Write-Host ''
Write-Host '=== Устройства ===' -ForegroundColor Cyan
& $adb devices -l

Write-Host ''
Write-Host 'Если устройство в статусе unauthorized — на экране ТВ нужно нажать «Разрешить».' -ForegroundColor Yellow
