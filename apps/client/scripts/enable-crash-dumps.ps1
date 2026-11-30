#!/usr/bin/env pwsh
<#
.SYNOPSIS
    为 cogito.exe 打开 Windows 错误报告（WER）本地转储。

.DESCRIPTION
    桌面端是 Tauri + WebView2 + 原生依赖（LanceDB / Arrow / ConPTY…）的混合体。
    `STATUS_HEAP_CORRUPTION (0xc0000374)` 这类崩溃**不走 Rust panic hook**，
    只会让进程被系统直接结束 —— 没有 dump 就只能靠猜。

    这个脚本在 HKCU 下登记 LocalDumps（不需要管理员），崩溃后到
    `%LOCALAPPDATA%\cogito-dumps` 取 `.dmp`，用 WinDbg：
        windbg -z <file>.dmp
        !analyze -v
        ~*kb
        !heap -p -a <address>
    看栈上落在 `lance_*` / `arrow_*` / `msedgewebview2` / `ntdll!RtlpHeap*`。

    DumpType：1 = mini，2 = full（默认）。full 更大，但堆破坏需要完整堆信息。

.EXAMPLE
    pwsh apps/client/scripts/enable-crash-dumps.ps1
    pwsh apps/client/scripts/enable-crash-dumps.ps1 -DumpType 1 -DumpCount 3
#>
[CmdletBinding()]
param(
    [ValidateSet(1, 2)]
    [int]$DumpType = 2,
    [int]$DumpCount = 10
)

$ErrorActionPreference = 'Stop'

$exe = 'cogito.exe'
# dev 构建（`pnpm dev:client`）的进程名同样是 cogito.exe，一套配置两边都覆盖
$dumpDir = Join-Path $env:LOCALAPPDATA 'cogito-dumps'
New-Item -ItemType Directory -Force -Path $dumpDir | Out-Null

$key = "HKCU:\Software\Microsoft\Windows\Windows Error Reporting\LocalDumps\$exe"
New-Item -Path $key -Force | Out-Null
New-ItemProperty -Path $key -Name DumpFolder -PropertyType ExpandString -Value '%LOCALAPPDATA%\cogito-dumps' -Force | Out-Null
New-ItemProperty -Path $key -Name DumpType -PropertyType DWord -Value $DumpType -Force | Out-Null
New-ItemProperty -Path $key -Name DumpCount -PropertyType DWord -Value $DumpCount -Force | Out-Null

Write-Host "已开启 $exe 的本地转储：$dumpDir（DumpType=$DumpType，保留 $DumpCount 份）"
Write-Host '复现崩溃后，再到 事件查看器 → Windows 日志 → 应用程序（事件 ID 1000）确认出错模块。'
