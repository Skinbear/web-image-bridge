@echo off
rem web-image-bridge: double-click to install, manage or uninstall.
rem UTF-8 without BOM, CRLF line ends.
setlocal
title web-image-bridge
for /f "tokens=2 delims=:." %%a in ('chcp') do set "OLD_CP=%%a"
chcp 65001 >nul

if not exist "%~dp0scripts\setup.mjs" (
  echo [!] 没有找到程序文件。请先把下载的 ZIP「全部解压」，再双击解压后文件夹里的 install.bat。
  echo     Please extract the whole ZIP first, then run install.bat from the extracted folder.
  goto failed
)

call :node_version
if %NODE_MAJOR% GEQ 20 goto run

echo [!] 需要 Node.js 20 或更高版本，这台电脑上没有找到。
where winget.exe >nul 2>nul
if errorlevel 1 goto manual
if /i "%~1"=="install" goto get_node
choice /c YN /n /m "现在自动安装 Node.js LTS 吗？Windows 可能会弹窗请求允许 [Y/N] "
if errorlevel 2 goto manual
:get_node
echo 正在安装 Node.js LTS。Windows 弹窗询问时，请选「是」。
winget.exe install --id OpenJS.NodeJS.LTS --exact --source winget
rem This window still has the PATH from before the installation.
set "PATH=%ProgramFiles%\nodejs;%PATH%"
call :node_version
if %NODE_MAJOR% GEQ 20 goto run

:manual
echo.
echo 请到 https://nodejs.org 下载并安装 LTS 版（一路点「下一步」），装好后重新双击 install.bat。

:failed
if "%~1"=="" pause
chcp %OLD_CP% >nul
exit /b 1

:node_version
set "NODE_MAJOR=0"
for /f "tokens=1 delims=v." %%v in ('node --version 2^>nul') do set "NODE_MAJOR=%%v"
exit /b 0

:run
rem Release the working directory before uninstall sends this folder to the Recycle Bin.
cd /d "%~dp0.."
rem Keep this on one line. Update replaces the batch file, uninstall moves it.
rem (goto) ends the batch without reopening it. ver resets its error code on success.
node "%~dp0scripts\setup.mjs" %* & if errorlevel 1 ((if "%~1"=="" pause) & exit /b 1) else ((goto) 2>nul & ver >nul)
