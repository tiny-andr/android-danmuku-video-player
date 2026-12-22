#requires -Version 7.0
<#
  测试口设备启动器（bplayer-test-hook v1）。
  -Mode smoke        : debug 包 + token/port extra，adb forward 后跑 test-hook-smoke.cjs
  -Mode gate-default : debug 包不带 extra，验证默认关闭（gate default-off）
  -Mode gate-release : release 包带 token/port extra，验证 release 无测试口（gate release-no-hooks）
  令牌由本脚本随机生成（24 字节 → 48 位 hex），只经 am start --es 与进程环境变量传递，不打印、不落盘。
#>
param(
  [ValidateSet('smoke', 'gate-default', 'gate-release')]
  [string]$Mode = 'smoke',
  [string]$Serial = $env:ANDROID_SERIAL,
  [string]$Video = $env:BPLAYER_TEST_VIDEO,
  [ValidateRange(1024, 65535)]
  [int]$Port = 9333,
  [string]$DebugPackage = 'com.danmuku.bplayer.android.dbg',
  [string]$ReleasePackage = 'com.danmuku.bplayer.android',
  [string]$Adb = 'adb',
  [switch]$KeepRunning
)

$ErrorActionPreference = 'Stop'
$activity = 'com.danmuku.bplayer.android.MainActivity'
$nodeScript = if ($Mode -eq 'smoke') { 'test-hook-smoke.cjs' } else { 'test-hook-gate.cjs' }
$activityPackage = if ($Mode -eq 'gate-release') { $ReleasePackage } else { $DebugPackage }
$needsExtra = $Mode -in @('smoke', 'gate-release')

function Invoke-Adb {
  param([string[]]$Arguments = @())
  $prefix = @()
  if ($Serial) { $prefix += @('-s', $Serial) }
  $all = @()
  if ($prefix.Count -gt 0) { $all += $prefix }
  if ($Arguments.Count -gt 0) { $all += $Arguments }
  $output = & $Adb @all 2>&1
  if ($LASTEXITCODE -ne 0) {
    # 不回显命令行参数，避免任何情况下把令牌带进错误输出。
    throw "adb 命令失败（退出码 $LASTEXITCODE）"
  }
  return $output
}

function New-TestToken {
  $bytes = New-Object byte[] 24
  [System.Security.Cryptography.RandomNumberGenerator]::Fill($bytes)
  return (-join ($bytes | ForEach-Object { $_.ToString('x2') }))
}

$token = New-TestToken
$nodeExit = 1
try {
  $null = Invoke-Adb @('shell', 'am', 'force-stop', $activityPackage)

  $startArgs = @('shell', 'am', 'start', '-W', '-n', "$activityPackage/$activity")
  if ($needsExtra) {
    $startArgs += @('--es', 'bplayerTestToken', $token)
    $startArgs += @('--ei', 'bplayerTestPort', "$Port")
  }
  $null = Invoke-Adb $startArgs

  $null = Invoke-Adb @('forward', "tcp:$Port", "tcp:$Port")

  $env:BPLAYER_TEST_URL = "http://127.0.0.1:$Port"
  $env:BPLAYER_TEST_TOKEN = $token
  if ($Video) { $env:BPLAYER_TEST_VIDEO = $Video }

  Start-Sleep -Seconds 2

  $scriptPath = Join-Path $PSScriptRoot $nodeScript
  $nodeArgs = @($scriptPath)
  if ($Mode -eq 'gate-default') {
    $nodeArgs += 'default-off'
  } elseif ($Mode -eq 'gate-release') {
    $nodeArgs += 'release-no-hooks'
  }

  & node @nodeArgs
  $nodeExit = $LASTEXITCODE
} finally {
  try { $null = Invoke-Adb @('forward', '--remove', "tcp:$Port") } catch {}
  Remove-Item Env:BPLAYER_TEST_TOKEN -ErrorAction SilentlyContinue
  Remove-Item Env:BPLAYER_TEST_URL -ErrorAction SilentlyContinue
  if (-not $KeepRunning) {
    try { $null = Invoke-Adb @('shell', 'am', 'force-stop', $activityPackage) } catch {}
  }
}

exit $nodeExit
