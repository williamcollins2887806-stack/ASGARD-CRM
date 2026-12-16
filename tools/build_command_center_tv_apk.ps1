# ASGARD Command Center TV APK builder (same toolchain as build_ting_tv_apk.ps1)
# Requires: C:\Java\jdk-17.0.2 + C:\Android\sdk
$ErrorActionPreference = 'Stop'
$env:JAVA_HOME = 'C:\Java\jdk-17.0.2'
$env:ANDROID_HOME = 'C:\Android\sdk'
$env:PATH = "$env:JAVA_HOME\bin;$env:ANDROID_HOME\cmdline-tools\latest\bin;$env:ANDROID_HOME\platform-tools;$env:PATH"

$Root = Split-Path -Parent $PSScriptRoot
$ApkDir = Join-Path $Root 'command-center-android'
$Www = Join-Path $ApkDir 'www'
$Src = Join-Path $Root 'public\command-center-tv'

if (!(Test-Path "$env:JAVA_HOME\bin\java.exe")) { throw "JDK 17 not found at $env:JAVA_HOME" }
if (!(Test-Path "$env:ANDROID_HOME\platforms\android-34")) { throw "Android SDK incomplete at $env:ANDROID_HOME" }

Write-Host '== sync www from public/command-center-tv =='
New-Item -ItemType Directory -Force -Path (Join-Path $Www 'sounds') | Out-Null
Copy-Item (Join-Path $Src '*') $Www -Recurse -Force

Push-Location $ApkDir
try {
  if (-not (Test-Path 'node_modules\@capacitor\cli')) {
    Write-Host '== npm install =='
    npm install --no-fund --no-audit
  }
  Write-Host '== cap sync android =='
  npx cap sync android
  Set-Content -Path (Join-Path $ApkDir 'android\local.properties') -Value 'sdk.dir=C\:\\Android\\sdk' -Encoding Ascii

  Write-Host '== gradle assembleDebug =='
  Push-Location android
  .\gradlew.bat assembleDebug --no-daemon
  Pop-Location

  $built = Join-Path $ApkDir 'android\app\build\outputs\apk\debug\app-debug.apk'
  if (-not (Test-Path $built)) { throw "APK not found: $built" }
  $outPublic = Join-Path $Root 'public\asgard-command-tv.apk'
  $outDesktop = Join-Path $env:USERPROFILE 'Desktop\asgard-command-tv.apk'
  Copy-Item $built $outPublic -Force
  Copy-Item $built $outDesktop -Force
  $mb = [math]::Round((Get-Item $built).Length / 1MB, 2)
  Write-Host "OK asgard-command-tv.apk ($mb MB) -> Desktop + public/" -ForegroundColor Green
} finally {
  Pop-Location
}
