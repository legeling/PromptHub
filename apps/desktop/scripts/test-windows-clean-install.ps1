# 仅在一次性托管 runner 上操作默认目录，拒绝接管已有安装、注册项或暂存数据。
param([Parameter(Mandatory)][string]$Installer)

$ErrorActionPreference = 'Stop'
if (!$IsWindows -or $env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
    throw 'Clean installation checks require a disposable GitHub-hosted Windows runner'
}
$principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
if (!$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Machine installation requires an elevated runner'
}

$InstallKey = 'Software\16181c11-b075-53d6-87cb-f192f9b74217'
$UninstallKey = 'Software\Microsoft\Windows\CurrentVersion\Uninstall\16181c11-b075-53d6-87cb-f192f9b74217'
$StateKey = 'Software\PromptHub\InstallerState'

function Assert-NoRegistration {
    foreach ($hive in @('HKCU:', 'HKLM:')) {
        foreach ($key in @($InstallKey, $UninstallKey, $StateKey)) {
            if (Test-Path -LiteralPath "$hive\$key") {
                throw "Unexpected registration $hive\$key"
            }
        }
    }
}

function Invoke-CleanInstall {
    param(
        [ValidateSet('/currentuser', '/allusers')][string]$Scope,
        [switch]$Default,
        [switch]$Explicit
    )
    if ($Default -eq $Explicit) { throw 'Choose exactly one destination mode' }
    Assert-NoRegistration
    $hive = 'HKCU:'
    $parent = Join-Path $env:LOCALAPPDATA 'Programs'
    if ($Scope -eq '/allusers') {
        $hive = 'HKLM:'
        $parent = $env:ProgramFiles
    }
    if ($Explicit) {
        $parent = Join-Path $env:RUNNER_TEMP ("ph263-" + $Scope.Substring(1))
        if (Test-Path -LiteralPath $parent) { throw "Existing test parent $parent" }
    }

    # 默认用户路径为 LocalAppData\Programs\PromptHub。省略 /D 才能覆盖安装器自行选址。
    $target = Join-Path $parent 'PromptHub'
    $arguments = @('/S', $Scope)
    if ($Explicit) { $arguments += "/D=$target" }
    $exe = Join-Path $target 'PromptHub.exe'
    $uninstaller = Join-Path $target 'Uninstall PromptHub.exe'
    $parked = "$target.prompthub-upgrade-data"
    if ((Test-Path -LiteralPath $target) -or (Test-Path -LiteralPath $parked)) {
        throw "Refusing to reuse $target or its parked data"
    }

    try {
        Write-Host "Clean install $arguments with absent target $target"
        $setup = Start-Process -FilePath $Installer -ArgumentList $arguments -Wait -PassThru
        if ($setup.ExitCode -ne 0) { throw "Setup $arguments exited $($setup.ExitCode)" }
        if (!(Test-Path -LiteralPath $exe -PathType Leaf) -or !(Test-Path -LiteralPath $uninstaller -PathType Leaf)) {
            throw "Missing application or uninstaller in $target"
        }
        $location = Get-ItemPropertyValue -LiteralPath "$hive\$InstallKey" -Name InstallLocation
        if ($location -ne $target) { throw "Wrong installation scope or directory $location" }
        pnpm exec node --experimental-strip-types scripts/smoke-windows-packaged-startup.mts $exe
        if ($LASTEXITCODE -ne 0) { throw "Installed application failed to start at $target" }
    } finally {
        # _?= 必须放最后。在原位置等待真正的卸载进程退出，只清理它无法自行删除的文件。
        if (Test-Path -LiteralPath $uninstaller -PathType Leaf) {
            $remove = Start-Process -FilePath $uninstaller -ArgumentList @('/S', $Scope, "_?=$target") -Wait -PassThru
            if ($remove.ExitCode -ne 0) { throw "Uninstaller exited $($remove.ExitCode)" }
            Assert-NoRegistration
            if (Test-Path -LiteralPath $uninstaller) { [IO.File]::Delete($uninstaller) }
            if (Test-Path -LiteralPath $target) { [IO.Directory]::Delete($target, $false) }
        }
        if ((Test-Path -LiteralPath $target) -or (Test-Path -LiteralPath $parked)) {
            throw "Incomplete cleanup at $target"
        }
        if ($Explicit -and (Test-Path -LiteralPath $parent)) { [IO.Directory]::Delete($parent, $false) }
    }
    Write-Host "Verified clean setup, startup and uninstall $arguments"
}

Invoke-CleanInstall '/currentuser' -Default
Invoke-CleanInstall '/allusers' -Default
Invoke-CleanInstall '/currentuser' -Explicit
Invoke-CleanInstall '/allusers' -Explicit
