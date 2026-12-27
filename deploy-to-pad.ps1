# 将 desk-core 一键同步并重启到 Android 平板 Termux 中枢
# 用法：powershell -ExecutionPolicy Bypass -File .\deploy-to-pad.ps1 -Target 192.168.1.112:5555
param(
    [Parameter(Mandatory = $true)]
    [string]$Target,
    [string]$Adb = ''
)

$ErrorActionPreference = 'Stop'
if (-not $Adb) {
    $cmd = Get-Command adb -ErrorAction SilentlyContinue
    if ($cmd) { $Adb = $cmd.Source }
    elseif (Test-Path "$env:LOCALAPPDATA\Android\Sdk\platform-tools\adb.exe") {
        $Adb = "$env:LOCALAPPDATA\Android\Sdk\platform-tools\adb.exe"
    } else {
        throw '未找到 adb.exe，请先安装 Android Platform-Tools 或通过 -Adb 指定路径'
    }
}

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$stageTar = Join-Path $env:TEMP 'desk-core-deploy.tar'

# 确保 .sh 脚本为 LF 换行，避免 Termux 报 ^M 错误
foreach ($sh in @('start-termux.sh', 'stop-termux.sh', 'boot-termux.sh')) {
    $p = Join-Path $root $sh
    if (Test-Path $p) {
        $txt = [System.IO.File]::ReadAllText($p).Replace("`r`n", "`n")
        [System.IO.File]::WriteAllText($p, $txt, (New-Object System.Text.UTF8Encoding($false)))
    }
}

Write-Host "[1/4] 打包 desk-core ..."
if (Test-Path $stageTar) { Remove-Item $stageTar -Force }
tar.exe -cf $stageTar -C $root --exclude=data --exclude=.git --exclude=.github --exclude=test --exclude=android-voice --exclude=deploy-to-pad.ps1 --exclude=public/local-theme.css .

Write-Host "[2/4] 推送到目标平板 ($Target) ..."
& $Adb connect $Target | Out-Null
& $Adb -s $Target push $stageTar /data/local/tmp/desk-core.tar

Write-Host "[3/4] 解压到 Termux 并配置启动脚本 ..."
$remoteCmd = @'
run-as com.termux sh -c '
export PREFIX=/data/data/com.termux/files/usr
export HOME=/data/data/com.termux/files/home
export PATH=$PREFIX/bin:$PATH
export LD_LIBRARY_PATH=$PREFIX/lib
mkdir -p "$HOME/desk-core" "$HOME/.termux/boot"
tar -xf /data/local/tmp/desk-core.tar -C "$HOME/desk-core"
chmod +x "$HOME/desk-core/start-termux.sh" "$HOME/desk-core/stop-termux.sh" "$HOME/desk-core/boot-termux.sh"
cp "$HOME/desk-core/boot-termux.sh" "$HOME/.termux/boot/start-desk-core.sh"
chmod 755 "$HOME/.termux/boot/start-desk-core.sh"
sh "$HOME/desk-core/start-termux.sh"
sleep 2
cat "$HOME/desk-core/data/core.log"
'
rm -f /data/local/tmp/desk-core.tar
'@
& $Adb -s $Target shell $remoteCmd

Write-Host "[4/4] 验证中枢健康接口 ..."
Start-Sleep -Seconds 1
& $Adb -s $Target shell 'run-as com.termux /data/data/com.termux/files/usr/bin/curl -s http://127.0.0.1:8890/api/health'
Write-Host ""
