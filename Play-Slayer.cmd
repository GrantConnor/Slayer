@echo off
setlocal EnableExtensions DisableDelayedExpansion
set "SLAYER_BOOTSTRAP_ROOT=%~dp0."
set "SLAYER_BOOTSTRAP_UPDATED="
rem Parse the whole block before Git can replace this batch file.
(
 powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "$root=$env:SLAYER_BOOTSTRAP_ROOT; $env:GIT_TERMINAL_PROMPT='0'; $env:GCM_INTERACTIVE='never'; try { if (Get-Command git -ErrorAction SilentlyContinue) { $remote=& git -C $root remote get-url origin 2>$null; if ($LASTEXITCODE -eq 0 -and $remote -match '^(https://github\.com/GrantConnor/Slayer(?:\.git)?/?|git@github\.com:GrantConnor/Slayer(?:\.git)?)$') { $branch=& git -C $root branch --show-current; if ($LASTEXITCODE -eq 0 -and $branch -eq 'main') { $dirty=& git -C $root status --porcelain --untracked-files=no; if ($LASTEXITCODE -eq 0 -and -not $dirty) { Write-Host 'Checking GitHub before loading game launcher...'; & git -C $root -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=20 pull --ff-only origin main; if ($LASTEXITCODE -eq 0) { $env:SLAYER_BOOTSTRAP_UPDATED='1' } else { Write-Warning 'Bootstrap update failed; trying local launcher.' } } else { Write-Warning 'Local changes or Git error; not overwriting files.' } } } } } catch { Write-Warning $_.Exception.Message }; & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root 'Play-Slayer.ps1'); exit $LASTEXITCODE"
 if errorlevel 1 (
  echo Slayer Hub could not launch. Review the message above.
  pause
  exit /b 1
 )
 exit /b 0
)
