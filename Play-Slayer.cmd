@echo off
setlocal EnableExtensions DisableDelayedExpansion
set "SLAYER_RESTART_FROM_UPDATE="
:launch
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Play-Slayer.ps1"
if errorlevel 43 goto failed
if errorlevel 42 (
 set "SLAYER_RESTART_FROM_UPDATE=1"
 echo Slayer Hub is restarting to update...
 goto launch
)
if errorlevel 1 goto failed
exit /b 0
:failed
echo Slayer Hub could not launch. Review the message above.
pause
exit /b 1
