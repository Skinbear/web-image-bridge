# web-image-bridge: the one-line install in the README saves this file and runs it.
# UTF-8 with BOM: Windows PowerShell 5.1 reads a file without one in the system code page.
$ErrorActionPreference = 'Stop'
$repo = 'https://github.com/Skinbear/web-image-bridge'
# Not $HOME: Windows PowerShell does not take that one from USERPROFILE.
$dir = Join-Path $env:USERPROFILE 'web-image-bridge'

function Stop-Install([string]$reason) {
  Write-Host "[!] $reason" -ForegroundColor Red
  Write-Host "    解决后重新运行一次安装命令即可：$repo#一键安装"
  exit 1
}

function Test-Git { [bool](Get-Command git -CommandType Application -ErrorAction SilentlyContinue) }

if (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'scripts\setup.mjs')) {
  # Started from a folder that has the program already: install that one, not a second copy.
  $dir = $PSScriptRoot
} else {
  if (-not (Test-Git)) {
    if (-not (Get-Command winget -CommandType Application -ErrorAction SilentlyContinue)) {
      Stop-Install '没有找到 Git，这台电脑上也没有 winget，不能自动安装。请到 https://git-scm.com 下载并安装 Git。'
    }
    Write-Host '正在安装 Git。Windows 弹窗询问时，请选「是」。'
    winget install --id Git.Git --exact --source winget
    # This window still has the PATH from before the installation.
    foreach ($scope in 'Machine', 'User') { $env:Path += ';' + [Environment]::GetEnvironmentVariable('Path', $scope) }
    if (-not (Test-Git)) { Stop-Install 'Git 没有装好。也可以到 https://git-scm.com 下载并安装。' }
  }

  if (Test-Path -LiteralPath (Join-Path $dir '.git')) {
    Write-Host "正在更新 $dir"
    git -C $dir pull --ff-only
    if ($LASTEXITCODE -ne 0) {
      Write-Host '[!] 没有更新成功：安装文件夹里有改动过的文件，或网络不通。继续安装现有的版本。' -ForegroundColor Yellow
    }
  } elseif (Test-Path -LiteralPath (Join-Path $dir 'install.bat')) {
    Write-Host "$dir 是用 ZIP 安装的，直接修复。要更新时，在管理菜单里选「更新到最新版」。"
  } else {
    Write-Host "正在下载到 $dir"
    git clone "$repo.git" $dir
    if ($LASTEXITCODE -ne 0) { Stop-Install "下载失败。请检查网络或代理，并确认 $dir 不存在或是空文件夹。" }
  }
}

& (Join-Path $dir 'install.bat') install
exit $LASTEXITCODE
