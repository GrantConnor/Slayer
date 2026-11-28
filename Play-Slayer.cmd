@echo off
setlocal
:launch
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Play-Slayer.ps1"
set "SLAYER_EXIT=%ERRORLEVEL%"
if "%SLAYER_EXIT%"=="42" (
 echo Slayer Hub is restarting to update...
 goto launch
)
if not "%SLAYER_EXIT%"=="0" (
 echo Slayer Hub could not launch. Review the message above.
 pause
 exit /b 1
)
exit /b 0
